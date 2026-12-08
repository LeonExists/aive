import assert from "node:assert/strict";
import { access, copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Project } from "../../src/core/types.ts";
import { cfrTargetRate, importMedia, nearestStandardRate } from "../../src/engine/import.ts";
import type { ImportStage } from "../../src/engine/import.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { probe } from "../../src/engine/probe.ts";
import { makeTempDir, makeTestVideo } from "../helpers/media.ts";

const emptyProject = (): Project => ({ aive: "1.0", output: { width: 320, height: 240, fps: 30 }, media: {}, tracks: [] });
const exists = (f: string): Promise<boolean> => access(f).then(() => true, () => false);

let dir: string;
before(async () => {
  dir = await makeTempDir("aive-import-");
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("nearestStandardRate", () => {
  assert.equal(nearestStandardRate(29.5), "30000/1001");
  assert.equal(nearestStandardRate(23.9), "24000/1001");
  assert.equal(nearestStandardRate(26.5), "25");
  assert.equal(nearestStandardRate(61), "60");
});

test("cfrTargetRate: nominal standard rate wins, else nearest to the average", () => {
  assert.equal(cfrTargetRate(30, 21), "30");
  assert.equal(cfrTargetRate(30000 / 1001, 21), "30000/1001");
  assert.equal(cfrTargetRate(90000, 28), "30000/1001"); // nominal is not a standard rate
  assert.equal(cfrTargetRate(undefined, 24.1), "24");
});

test("import CFR files: ids, relative paths, proxy, progress, purity", async () => {
  const proj = join(dir, "cfr");
  const a = await makeTestVideo({ seconds: 2 });
  const b = await makeTestVideo({ seconds: 2, fps: 25, audio: false });
  const original = emptyProject();
  const events: Array<[string, ImportStage, number]> = [];
  const { project, imported } = await importMedia(proj, original, [a, b], {
    proxies: true,
    proxyHeight: 144,
    onProgress: (id, stage, f) => events.push([id, stage, f]),
  });
  assert.deepEqual(original, emptyProject(), "input project untouched");
  assert.deepEqual(imported.map((i) => i.id), ["m1", "m2"]);
  assert.ok(imported.every((i) => !i.reused));
  assert.deepEqual(Object.keys(project.media), ["m1", "m2"]);

  const m1 = project.media["m1"]!;
  assert.ok(!m1.path.includes("\\"));
  assert.equal(m1.proxy, ".aive/proxies/m1.mp4");
  assert.equal(m1.normalized, undefined);
  assert.equal(m1.info?.width, 320);
  assert.ok(m1.info?.fingerprint.startsWith("fp1-"));
  assert.equal(imported[0]?.source, a);

  const proxyInfo = await probe(join(proj, m1.proxy!));
  assert.equal(proxyInfo.height, 144);
  assert.equal(proxyInfo.width, 192);
  assert.equal(proxyInfo.hasAudio, true);
  assert.equal(project.media["m2"]?.proxy, ".aive/proxies/m2.mp4");
  assert.equal((await probe(join(proj, ".aive/proxies/m2.mp4"))).hasAudio, false);

  const proxyEvents = events.filter(([id, s]) => id === "m1" && s === "proxy");
  assert.ok(proxyEvents.length >= 2);
  assert.equal(proxyEvents.at(-1)?.[2], 1);
  assert.ok(events.every(([, , f]) => f >= 0 && f <= 1));
});

test("import without proxies makes none; audio-only gets no proxy", async () => {
  const proj = join(dir, "noproxy");
  const audio = await makeTestVideo({ seconds: 1, audio: true });
  const { project } = await importMedia(proj, emptyProject(), [audio], { proxies: false, proxyHeight: 144 });
  assert.equal(project.media["m1"]?.proxy, undefined);
  assert.equal(await exists(join(proj, ".aive", "proxies")), false);
});

test("import VFR file: normalized CFR copy is used for info and proxy", async () => {
  const proj = join(dir, "vfr");
  const vfr = await makeTestVideo({ seconds: 3, fps: 30, vfr: true });
  const srcInfo = await probe(vfr);
  assert.equal(srcInfo.vfr, true);
  const { project } = await importMedia(proj, emptyProject(), [vfr], { proxies: true, proxyHeight: 144 });
  const ref = project.media["m1"]!;
  assert.equal(ref.normalized, ".aive/normalized/m1.mp4");
  const norm = await probe(join(proj, ref.normalized!));
  assert.equal(norm.vfr, false);
  // The camera's nominal rate (30) is a standard rate, so it wins over the ~21 fps average.
  assert.ok(Math.abs((norm.fps ?? 0) - 30) < 0.05, `fps ${norm.fps}`);
  assert.equal(ref.info?.vfr, false);
  assert.equal(ref.info?.fingerprint, srcInfo.fingerprint, "original fingerprint kept");
  assert.equal((await probe(join(proj, ref.proxy!))).height, 144);
});

test("re-import reuses the id and does no work; missing proxy is regenerated", async () => {
  const proj = join(dir, "dedup");
  const a = await makeTestVideo({ seconds: 2 });
  const opts = { proxies: true, proxyHeight: 144 };
  const first = await importMedia(proj, emptyProject(), [a], opts);
  const proxyFile = join(proj, ".aive/proxies/m1.mp4");

  const events: string[] = [];
  const again = await importMedia(proj, first.project, [a], { ...opts, onProgress: (_i, s) => events.push(s) });
  assert.equal(again.imported[0]?.id, "m1");
  assert.equal(again.imported[0]?.reused, true);
  assert.deepEqual(Object.keys(again.project.media), ["m1"]);
  assert.deepEqual(events, [], "no work reported");

  await rm(proxyFile);
  const regen = await importMedia(proj, first.project, [a], opts);
  assert.equal(regen.imported[0]?.reused, true);
  assert.equal(await exists(proxyFile), true);

  // a different file gets the next id
  const c = await makeTestVideo({ seconds: 1, width: 160, height: 120 });
  const more = await importMedia(proj, first.project, [c], opts);
  assert.equal(more.imported[0]?.id, "m2");
});

test("re-import regenerates a missing normalized file", async () => {
  const proj = join(dir, "renorm");
  const vfr = await makeTestVideo({ seconds: 3, fps: 30, vfr: true });
  const opts = { proxies: false, proxyHeight: 144 };
  const first = await importMedia(proj, emptyProject(), [vfr], opts);
  const normFile = join(proj, ".aive/normalized/m1.mp4");
  await rm(normFile);
  const again = await importMedia(proj, first.project, [vfr], opts);
  assert.equal(again.imported[0]?.reused, true);
  assert.equal(await exists(normFile), true);
});

test("copy: true copies into <project>/media without collisions", async () => {
  const proj = join(dir, "copy");
  const a = await makeTestVideo({ seconds: 1 });
  const { project, imported } = await importMedia(proj, emptyProject(), [a], { proxies: false, proxyHeight: 144, copy: true });
  const ref = project.media["m1"]!;
  assert.match(ref.path, /^media\/test-1s-.*\.mp4$/);
  assert.equal(await exists(join(proj, ref.path)), true);
  assert.equal(imported[0]?.source, join(proj, ref.path));

  // same file name, different content: the second copy gets a suffix
  const c1 = join(dir, "c1", "clip.mp4");
  const c2 = join(dir, "c2", "clip.mp4");
  await mkdir(join(dir, "c1"), { recursive: true });
  await mkdir(join(dir, "c2"), { recursive: true });
  await copyFile(a, c1);
  await copyFile(await makeTestVideo({ seconds: 1, fps: 25 }), c2);
  const proj2 = join(dir, "copy2");
  const both = await importMedia(proj2, emptyProject(), [c1, c2], { proxies: false, proxyHeight: 144, copy: true });
  assert.equal(both.project.media["m1"]?.path, "media/clip.mp4");
  assert.equal(both.project.media["m2"]?.path, "media/clip-2.mp4");
});

test("import of a missing file throws MEDIA_NOT_FOUND", async () => {
  await assert.rejects(
    importMedia(join(dir, "x"), emptyProject(), [join(dir, "nope.mp4")], { proxies: false, proxyHeight: 144 }),
    (e: unknown) => (e as { code?: string }).code === "MEDIA_NOT_FOUND",
  );
});

/** All file paths below `root` (empty when it does not exist). */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

test("import: rotated portrait VFR file ends up upright in normalized copy and proxy", async () => {
  const proj = join(dir, "portrait");
  const src = await makeTestVideo({ seconds: 3, width: 320, height: 240, fps: 30, vfr: true });
  const rotated = join(dir, "portrait-src.mp4");
  await runFfmpeg(["-y", "-display_rotation", "90", "-i", src, "-c", "copy", rotated]);
  const srcInfo = await probe(rotated);
  assert.equal(srcInfo.vfr, true);
  assert.equal(srcInfo.height, 320);
  const { project } = await importMedia(proj, emptyProject(), [rotated], { proxies: true, proxyHeight: 144 });
  const ref = project.media["m1"]!;
  const norm = await probe(join(proj, ref.normalized!));
  assert.equal(norm.rotation, 0);
  assert.equal(norm.width, 240);
  assert.equal(norm.height, 320);
  assert.equal(ref.info?.height, 320);
  const proxy = await probe(join(proj, ref.proxy!));
  assert.equal(proxy.height, 144);
  assert.equal(proxy.width, 108);
});

test("import: VFR file without audio", async () => {
  const proj = join(dir, "vfr-noaudio");
  const vfr = await makeTestVideo({ seconds: 3, fps: 30, vfr: true, audio: false });
  const { project } = await importMedia(proj, emptyProject(), [vfr], { proxies: true, proxyHeight: 144 });
  const ref = project.media["m1"]!;
  assert.equal((await probe(join(proj, ref.normalized!))).hasAudio, false);
  assert.equal((await probe(join(proj, ref.proxy!))).hasAudio, false);
  assert.equal(ref.info?.hasAudio, false);
});

test("import: proxy never upscales and validates its height", async () => {
  const proj = join(dir, "small");
  const small = await makeTestVideo({ seconds: 1, width: 160, height: 120 });
  const { project } = await importMedia(proj, emptyProject(), [small], { proxies: true, proxyHeight: 144 });
  assert.equal((await probe(join(proj, project.media["m1"]!.proxy!))).height, 120);
  for (const bad of [143, 0, 1.5, Number.NaN]) {
    await assert.rejects(
      importMedia(proj, emptyProject(), [small], { proxies: true, proxyHeight: bad }),
      (e: unknown) => (e as { code?: string }).code === "PROXY_HEIGHT_INVALID",
    );
  }
});

test("import: a still image is rejected as MEDIA_UNSUPPORTED before anything is copied", async () => {
  const proj = join(dir, "still");
  const png = join(dir, "still.png");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", png]);
  await assert.rejects(
    importMedia(proj, emptyProject(), [png], { proxies: true, proxyHeight: 144, copy: true }),
    (e: unknown) => (e as { code?: string }).code === "MEDIA_UNSUPPORTED",
  );
  assert.deepEqual(await listFiles(proj), []);
});

test("import: abort leaves no partial files", async () => {
  const proj = join(dir, "abort");
  const vfr = await makeTestVideo({ seconds: 3, fps: 30, vfr: true });
  const ctl = new AbortController();
  await assert.rejects(
    importMedia(proj, emptyProject(), [vfr], {
      proxies: true,
      proxyHeight: 144,
      signal: ctl.signal,
      onProgress: (_id, stage, f) => {
        if (stage === "probe" && f === 1) ctl.abort();
      },
    }),
    (e: unknown) => (e as { code?: string }).code === "FFMPEG_ABORTED",
  );
  assert.deepEqual(await listFiles(proj), []);
});

test("import: a CFR MPEG-TS file is remuxed (stream copy) to MP4 and the remux is described", async () => {
  const { makeCodedVideo, framePts } = await import("../helpers/frame-media.ts");
  const proj = join(dir, "ts");
  const ts = await makeCodedVideo({ fps: "25", frames: 50, container: "ts" });
  const progress: string[] = [];
  const { project } = await importMedia(proj, emptyProject(), [ts], { proxies: false, proxyHeight: 144, onProgress: (_id, stage) => progress.push(stage) });
  const ref = project.media["m1"]!;
  assert.equal(ref.normalized, ".aive/normalized/m1.mp4");
  assert.ok(progress.includes("normalize"));
  const norm = join(proj, ref.normalized!);
  const info = await probe(norm);
  assert.equal(ref.info?.videoStream, info.videoStream);
  assert.equal(ref.info?.startTime, info.startTime);
  assert.equal(info.videoCodec, "h264");
  assert.equal(info.vfr, false);
  // stream copy: same number of frames, same spacing
  const a = await framePts(ts, 0);
  const b = await framePts(norm, info.videoStream!);
  assert.equal(b.length, a.length);
  b.forEach((p, n) => assert.ok(Math.abs(p - b[0]! - (a[n]! - a[0]!)) < 1e-3, `frame ${n}`));
  // mp4/mkv sources are not remuxed
  const mkv = await makeCodedVideo({ fps: "25", frames: 50, container: "mkv" });
  const { project: p2 } = await importMedia(join(dir, "mkv"), emptyProject(), [mkv], { proxies: false, proxyHeight: 144 });
  assert.equal(p2.media["m1"]!.normalized, undefined);
});

test("stored media paths: relative inside the project, absolute (forward slashes) outside it", async () => {
  const proj = join(dir, "paths");
  await mkdir(join(proj, "media"), { recursive: true });
  const outsideFile = await makeTestVideo({ seconds: 1 });
  const insideFile = join(proj, "media", "inside.mp4");
  await copyFile(outsideFile, insideFile);
  const { project } = await importMedia(proj, emptyProject(), [outsideFile], { proxies: false, proxyHeight: 144 });
  const outside = project.media["m1"]!.path;
  assert.ok(!outside.startsWith(".."), outside);
  assert.equal(outside, outsideFile.split("\\").join("/"));
  // A second, different file inside the project is stored relative.
  await runFfmpeg(["-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1", "-y", insideFile]);
  const { project: p2 } = await importMedia(proj, emptyProject(), [insideFile], { proxies: false, proxyHeight: 144 });
  assert.equal(p2.media["m1"]!.path, "media/inside.mp4");
});

test("import: checkpoints save the entry before the proxy, then the proxy; a re-run completes a missing proxy", async () => {
  const proj = join(dir, "checkpoints");
  const video = await makeTestVideo({ seconds: 2 });
  const seen: Array<[string, string, boolean, boolean]> = [];
  const { project, imported } = await importMedia(proj, emptyProject(), [video], {
    proxies: true,
    proxyHeight: 144,
    onCheckpoint: async (p, cp) => {
      const ref = p.media[cp.id]!;
      seen.push([cp.id, cp.stage, ref.info !== undefined, ref.proxy !== undefined]);
      if (cp.stage === "registered") assert.equal(await exists(join(proj, ".aive", "proxies", "m1.mp4")), false, "no proxy file yet at the first checkpoint");
    },
  });
  assert.deepEqual(seen, [["m1", "registered", true, false], ["m1", "proxy", true, true]]);
  assert.equal(imported[0]!.proxy, "done");

  // the proxy goes missing (e.g. the first run was killed): a re-run rebuilds only that
  await rm(join(proj, ".aive", "proxies", "m1.mp4"));
  const stages: string[] = [];
  const again = await importMedia(proj, project, [video], { proxies: true, proxyHeight: 144, onCheckpoint: (_p, cp) => void stages.push(cp.stage) });
  assert.deepEqual(stages, ["proxy"]);
  assert.deepEqual([again.imported[0]!.reused, again.imported[0]!.proxy], [true, "done"]);
  assert.ok(await exists(join(proj, ".aive", "proxies", "m1.mp4")));

  // proxy states without checkpoints
  const none = await importMedia(join(dir, "noproxy"), emptyProject(), [video], { proxies: false, proxyHeight: 144 });
  assert.equal(none.imported[0]!.proxy, "skipped");
});
