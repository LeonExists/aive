import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { composite, parseHexColor, type CompositeLayer } from "../../src/compositor/composite.ts";
import { frameFileName, pictureSource, renderFrame, renderFrames, renderSourceFrames, sampleRange, sourceFrameFileName } from "../../src/compositor/frames.ts";
import { planLayer } from "../../src/compositor/geometry.ts";
import { openVideoReader } from "../../src/compositor/reader.ts";
import { resolveMediaPath } from "../../src/core/media-path.ts";
import { isAiveError } from "../../src/core/errors.ts";
import { projectPaths } from "../../src/core/paths.ts";
import { clipFrames, spans } from "../../src/core/timeline.ts";
import type { MediaInfo, Project, VideoTrack } from "../../src/core/types.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { probe } from "../../src/engine/probe.ts";
import { importMedia } from "../../src/engine/import.ts";
import { frameNumber, frameNumberRgb, makeCodedVideo, makeTempDir } from "../helpers/frame-media.ts";

const W = 32;
const H = 16;
const FRAME_BYTES = W * H * 4;

let dir: string;
let video: string; // 60 frames at 30 fps, 32x16
let info: MediaInfo;

before(async () => {
  dir = await makeTempDir("aive-frames-");
  video = await makeCodedVideo({ fps: "30", frames: 60, container: "mp4" });
  info = await probe(video, { fingerprint: "x" });
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const num = (f: Buffer): number => frameNumber(f, W, H);

/** Clip B (source 1.0-1.5 s) first, a gap, then clip A (source 0-0.5 s): a reordered timeline. */
function reordered(): Project {
  return {
    aive: "1.0",
    output: { width: W, height: H, fps: 30, background: "#102030" },
    media: { m1: { path: video, info: structuredClone(info) } },
    tracks: [{ id: "v1", kind: "video", clips: [
      { id: "B", media: "m1", in: 1, out: 1.5, at: 0 },
      { id: "A", media: "m1", in: 0, out: 0.5, at: 0.7 },
    ] }],
  };
}

/** What the render pipeline will do: per span, one sequential reader per layer, composited frame by frame. */
async function renderSequentially(projectDir: string, project: Project): Promise<Map<number, Buffer>> {
  const { width, height, fps } = project.output;
  const background = parseHexColor(project.output.background ?? "#000000");
  const out = new Map<number, Buffer>();
  for (const span of spans(project, fps)) {
    const readers = await Promise.all(span.video.map(async (rc) => {
      const file = resolveMediaPath(projectDir, project.media[rc.mediaId]!, "source");
      const src = await pictureSource(project, rc.mediaId, file);
      const plan = planLayer(src.size, rc.clip.transform, { width, height });
      if (!plan) return null;
      const reader = openVideoReader({ path: file, stream: src.stream, startTime: src.startTime, colorMatrix: src.colorMatrix,
        origin: rc.srcIn, index: span.first - clipFrames(rc, fps).first, frames: span.end - span.first, fps, plan });
      return { reader, plan, opaque: !src.hasAlpha };
    }));
    for (let i = span.first; i < span.end; i++) {
      const layers: CompositeLayer[] = [];
      for (const r of readers) {
        if (!r) continue;
        const next = await r.reader.next();
        assert.equal(next.done, false);
        layers.push({ data: next.value as Buffer, width: r.plan.width, height: r.plan.height, x: r.plan.x, y: r.plan.y, opacity: r.plan.opacity, opaque: r.opaque });
      }
      out.set(i, composite(layers, { width, height, background }));
    }
    for (const r of readers) await r?.reader.return(undefined);
  }
  return out;
}

test("sampleRange: times a, a + 1/rate, ... below b", () => {
  assert.deepEqual(sampleRange(0, 1, 4), [0, 0.25, 0.5, 0.75]);
  assert.deepEqual(sampleRange(0.1, 0.5, 10), [0.1, 0.2, 0.3, 0.4]);
  assert.equal(sampleRange(0, 1, 30).length, 30);
  assert.equal(sampleRange(2, 3.0001, 1).length, 2);
  assert.deepEqual(sampleRange(3, 3, 5), []);
  assert.deepEqual(sampleRange(4, 3, 5), []);
  assert.throws(() => sampleRange(0, 1, 0), (e) => isAiveError(e) && e.code === "RANGE_INVALID");
  assert.equal(sampleRange(0, 10, 30, 300).length, 300);
  // counted before allocating: a billion frames fail at once
  assert.throws(() => sampleRange(0, 1e6, 1e3, 300), (e) => isAiveError(e) && e.code === "TOO_MANY_FRAMES" && e.details?.["requested"] === 1e9);
  assert.throws(() => sampleRange(0, 1e300, 1e300, 300), (e) => isAiveError(e) && e.code === "TOO_MANY_FRAMES");
});

test("renderFrame: a reordered two-clip timeline shows the right source frame at each index", async () => {
  const project = reordered();
  // B covers frames 0..14 (source 30..44); gap 15..20; A covers frames 21..35 (source 0..14)
  for (const [index, source] of [[0, 30], [7, 37], [14, 44], [21, 0], [28, 7], [35, 14]] as const) {
    const f = await renderFrame(dir, project, index);
    assert.equal(f.length, FRAME_BYTES);
    assert.equal(num(f), source, `frame ${index}`);
  }
});

test("renderFrame is byte-identical to sequential reading + compositing, frame by frame", async () => {
  const mkv = await makeCodedVideo({ fps: "25", frames: 50, container: "mkv", bframes: true });
  for (const fps of [30, 23.976]) {
    const project = reordered();
    project.output.fps = fps;
    project.media["m2"] = { path: mkv, info: await probe(mkv, { fingerprint: "y" }) };
    project.tracks.push({ id: "v2", kind: "video", clips: [{ id: "C", media: "m2", in: 0.012, out: 1.2, at: 0.1, transform: { scale: 0.5, x: 3, opacity: 0.6 } }] });
    const seq = await renderSequentially(dir, project);
    assert.ok(seq.size > 30);
    await Promise.all([...seq].map(async ([i, want]) => {
      const still = await renderFrame(dir, project, i);
      assert.ok(still.equals(want), `${fps} fps: frame ${i}`);
    }));
  }
});

test("renderFrame: a gap renders the background colour, as does the frame after the last clip", async () => {
  const project = reordered();
  for (const index of [15, 18, 20, 36, 500]) {
    const f = await renderFrame(dir, project, index);
    assert.equal(f.length, FRAME_BYTES);
    for (let i = 0; i < f.length; i += 4) {
      if (f[i] !== 0x10 || f[i + 1] !== 0x20 || f[i + 2] !== 0x30 || f[i + 3] !== 255) assert.fail(`pixel ${i / 4} of frame ${index} is not the background`);
    }
  }
});

test("renderFrame: default background is black; hidden tracks draw nothing", async () => {
  const project = reordered();
  delete project.output.background;
  const f = await renderFrame(dir, project, 17);
  assert.ok(f.every((v, i) => (i % 4 === 3 ? v === 255 : v === 0)));
  project.output.background = "#102030";
  project.tracks[0]!.hidden = true;
  const g = await renderFrame(dir, project, 3);
  assert.equal(g.every((v, i) => v === [0x10, 0x20, 0x30, 255][i % 4]), true);
});

test("renderFrame: layers stack in track order, transforms and opacity apply", async () => {
  const project = reordered();
  project.output = { width: 64, height: 32, fps: 30, background: "#000000" };
  project.tracks = [
    { id: "v1", kind: "video", clips: [{ id: "bottom", media: "m1", in: 0, out: 1, at: 0 }] },
    { id: "v2", kind: "video", clips: [{ id: "top", media: "m1", in: 1, out: 2, at: 0, transform: { scale: 0.5 } }] },
  ];
  const f = await renderFrame(dir, project, 10);
  // bottom fills 64x32 (frame 10), top is 32x16 at (16, 8) showing frame 40
  assert.equal(frameNumber(f, 64, 32, 2), 10, "outside the top picture the bottom layer shows");
  const top = Buffer.alloc(32 * 16 * 4);
  for (let y = 0; y < 16; y++) f.copy(top, y * 32 * 4, ((y + 8) * 64 + 16) * 4, ((y + 8) * 64 + 48) * 4);
  assert.equal(frameNumber(top, 32, 16), 40);

  (project.tracks[1] as VideoTrack).clips[0]!.transform = { opacity: 0.5 };
  const half = await renderFrame(dir, project, 10);
  const a = await renderFrame(dir, { ...project, tracks: [project.tracks[0]!] }, 10);
  const b = await renderFrame(dir, { ...project, tracks: [{ ...project.tracks[1]!, clips: [{ ...(project.tracks[1] as VideoTrack).clips[0]!, transform: undefined }] } as VideoTrack] }, 10);
  for (let i = 0; i < half.length; i += 4) for (let c = 0; c < 3; c++) assert.ok(Math.abs(half[i + c]! - (a[i + c]! + b[i + c]!) / 2) <= 1);
});

test("renderFrame: an anamorphic 32x16 source with SAR 1:2 fills a square frame under contain", async () => {
  const file = await makeCodedVideo({ fps: "25", frames: 10, container: "mp4", sar: "1/2" });
  const minfo = await probe(file, { fingerprint: "z" });
  assert.deepEqual([minfo.width, minfo.height, minfo.sar], [16, 16, "1:2"]);
  const project: Project = { aive: "1.0", output: { width: 16, height: 16, fps: 25, background: "#FF0000" }, media: { a: { path: file, info: minfo } },
    tracks: [{ id: "v", kind: "video", clips: [{ id: "c", media: "a", at: 0, in: 0, out: 0.4 }] }] };
  const f = await renderFrame(dir, project, 3);
  for (let i = 0; i < f.length; i += 4) assert.ok(!(f[i] === 255 && f[i + 1] === 0 && f[i + 2] === 0), `pixel ${i / 4} shows the background`);
  assert.equal(frameNumber(f, 16, 16), 3);
});

test("renderFrame: an alpha source is blended over what is below", async () => {
  const file = await makeCodedVideo({ fps: "25", frames: 10, container: "mov", alpha: true });
  const minfo = await probe(file, { fingerprint: "a" });
  assert.equal(minfo.hasAlpha, true);
  const project: Project = { aive: "1.0", output: { width: W, height: H, fps: 25, background: "#FF0000" }, media: { a: { path: file, info: minfo } },
    tracks: [{ id: "v", kind: "video", clips: [{ id: "c", media: "a", at: 0, in: 0, out: 0.4 }] }] };
  const f = await renderFrame(dir, project, 4);
  assert.equal(frameNumberRgb(f, W, H), 4, "opaque top half shows the source");
  const bottom = ((H - 2) * W + 4) * 4;
  assert.deepEqual([...f.subarray(bottom, bottom + 4)], [255, 0, 0, 255], "transparent bottom half shows the background");
});

test("renderFrame: media info from older imports (no stream facts) is probed from the file", async () => {
  const project = reordered();
  const ref = project.media["m1"]!;
  ref.info = { duration: 2, hasVideo: true, hasAudio: false, fingerprint: "x" };
  assert.equal(num(await renderFrame(dir, project, 0)), 30);
});

test("renderFrame: MEDIA_NOT_FOUND, MEDIA_UNKNOWN, TRANSFORM_INVALID", async () => {
  const project = reordered();
  project.media["m1"]!.path = "nope/missing.mp4";
  await assert.rejects(renderFrame(dir, project, 0), (e) => isAiveError(e) && e.code === "MEDIA_NOT_FOUND");
  const other = reordered();
  (other.tracks[0] as VideoTrack).clips[0]!.media = "zz";
  await assert.rejects(renderFrame(dir, other, 0), (e) => isAiveError(e) && e.code === "MEDIA_UNKNOWN");
  const bad = reordered();
  (bad.tracks[0] as VideoTrack).clips[0]!.transform = { scale: 0 };
  await assert.rejects(renderFrame(dir, bad, 0), (e) => isAiveError(e) && e.code === "TRANSFORM_INVALID");
});

test("frameFileName: time and frame in the name, so different frames never share one", () => {
  assert.equal(frameFileName(1.5, 45), "frame-000001500-f0000045.png");
  assert.notEqual(frameFileName(0.0333, 0), frameFileName(0.03334, 1));
});

test("renderFrames: PNGs in input order, deterministic, named by time and frame", async () => {
  const project = reordered();
  const out1 = join(dir, "out1");
  const out2 = join(dir, "out2");
  const times = [0.5, 0, 0.25, 1.5, 0.0333, 0.03334];
  const first = await renderFrames(dir, project, times, { outDir: out1, concurrency: 2 });
  assert.deepEqual(first.map((r) => r.t), times);
  assert.deepEqual(first.map((r) => r.frame), [15, 0, 7, 45, 0, 1]);
  assert.deepEqual(first.map((r) => r.path.slice(out1.length + 1)), times.map((t, i) => frameFileName(t, first[i]!.frame)));
  assert.equal((await readdir(out1)).length, 6);
  const second = await renderFrames(dir, project, times, { outDir: out2 });
  for (let i = 0; i < times.length; i++) {
    assert.ok((await readFile(first[i]!.path)).equals(await readFile(second[i]!.path)), `png ${i} identical`);
  }
  // the PNG shows the right picture: decode with ffmpeg
  const raw = join(dir, "decoded.rgba");
  await runFfmpeg(["-y", "-i", first[1]!.path, "-f", "rawvideo", "-pix_fmt", "rgba", raw]);
  assert.equal(num(await readFile(raw)), 30);
});

test("renderFrames: width downsizes (keeping the aspect ratio), default folder is .aive/frames, bad times are rejected", async () => {
  const project = reordered();
  const [r] = await renderFrames(dir, project, [0.1], { width: 16 });
  assert.equal(r!.path, join(projectPaths(dir).frames, frameFileName(0.1, 3)));
  const png = await readFile(r!.path);
  assert.equal(png.readUInt32BE(16), 16);
  assert.equal(png.readUInt32BE(20), 8);
  const [full] = await renderFrames(dir, project, [0.1], { width: 4000 }); // wider than the output: not enlarged
  assert.equal((await readFile(full!.path)).readUInt32BE(16), W);
  await assert.rejects(renderFrames(dir, project, [-1]), (e) => isAiveError(e) && e.code === "TIME_INVALID");
  await assert.rejects(renderFrames(dir, project, [Number.NaN]), (e) => isAiveError(e) && e.code === "TIME_INVALID");
});

test("renderFrames: the first failure stops the rest and is the rejection", async () => {
  const project = reordered();
  project.tracks.push({ id: "v2", kind: "video", clips: [{ id: "X", media: "gone", in: 0, out: 1, at: 0.7 }] });
  project.media["gone"] = { path: "nope/missing.mp4" };
  const outDir = join(dir, "fail");
  const times = [0.8, ...Array.from({ length: 30 }, (_, i) => i / 100)];
  await assert.rejects(renderFrames(dir, project, times, { outDir, concurrency: 1 }), (e) => isAiveError(e) && e.code === "MEDIA_NOT_FOUND");
  assert.deepEqual(await readdir(outDir), [], "nothing rendered after the failure");
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(renderFrames(dir, reordered(), [0, 0.1], { outDir, signal: ac.signal }), (e) => isAiveError(e) && e.code === "FFMPEG_ABORTED");
});

test("renderSourceFrames: the media's own frame at each source time, named by media and time", async () => {
  const project = reordered(); // the timeline does not matter: pictures come straight from m1
  const out = join(dir, "source");
  const times = [1, 0, 0.5];
  const got = await renderSourceFrames(dir, project, "m1", times, { outDir: out });
  assert.deepEqual(got.map((r) => r.t), times);
  assert.deepEqual(got.map((r) => r.path.slice(out.length + 1)), ["media-m1-000001000.png", "media-m1-000000000.png", "media-m1-000000500.png"]);
  assert.equal(sourceFrameFileName("m1", 5400), "media-m1-005400000.png");
  for (const [i, frame] of [30, 0, 15].entries()) {
    const raw = join(dir, `src-${i}.rgba`);
    await runFfmpeg(["-y", "-i", got[i]!.path, "-f", "rawvideo", "-pix_fmt", "rgba", raw]);
    assert.equal(num(await readFile(raw)), frame, `source time ${times[i]}`);
  }
  // same pixels as the timeline frame that shows that source frame (B plays source 1.0 at frame 0)
  const [timeline] = await renderFrames(dir, project, [0], { outDir: join(dir, "tl") });
  assert.ok((await readFile(timeline!.path)).equals(await readFile(got[0]!.path)));
  const [small] = await renderSourceFrames(dir, project, "m1", [0.5], { outDir: out, width: 16 });
  assert.equal((await readFile(small!.path)).readUInt32BE(16), 16);
});

test("renderSourceFrames: unknown media, no video, time past the end, bad time", async () => {
  const project = reordered();
  const dur = info.duration;
  await assert.rejects(renderSourceFrames(dir, project, "m9", [0]), (e) => isAiveError(e) && e.code === "MEDIA_UNKNOWN");
  await assert.rejects(renderSourceFrames(dir, project, "m1", [0, dur + 1]), (e) => isAiveError(e) && e.code === "TIME_BEYOND_MEDIA" && e.hint.includes("before"));
  await assert.rejects(renderSourceFrames(dir, project, "m1", [-1]), (e) => isAiveError(e) && e.code === "TIME_INVALID");
  project.media["m1"]!.info = { ...info, hasVideo: false };
  await assert.rejects(renderSourceFrames(dir, project, "m1", [0]), (e) => isAiveError(e) && e.code === "MEDIA_UNREADABLE");
});

/** A one-clip project over `mediaId` of `project.media`, `dur` seconds from source 0. */
function single(media: Project["media"], id: string, dur: number, fps: number, size: { width: number; height: number }, background = "#FF0000"): Project {
  return { aive: "1.0", output: { ...size, fps, background }, media, tracks: [{ id: "v", kind: "video", clips: [{ id: "c", media: id, at: 0, in: 0, out: dur }] }] };
}

test("negative timestamps: refused when read directly, normalised on import, then random access = sequential", async () => {
  const neg = await makeCodedVideo({ fps: "25", frames: 100, container: "mkv", tsOffset: -2 });
  const raw = single({ a: { path: neg, info: await probe(neg, { fingerprint: "n" }) } }, "a", 3, 25, { width: W, height: H });
  await assert.rejects(renderFrame(dir, raw, 10), (e) => isAiveError(e) && e.code === "FRAME_SEEK_FAILED" && /re-import/i.test(e.hint));
  const proj = join(dir, "neg");
  const { project: imported } = await importMedia(proj, raw, [neg], { proxies: false, proxyHeight: 144 });
  const id = Object.keys(imported.media).find((k) => imported.media[k]!.path.endsWith(".mkv") && imported.media[k]!.normalized)!;
  assert.ok(id, "the file got a normalized copy");
  const project = single(imported.media, id, 3.5, 30, { width: W, height: H });
  const seq = await renderSequentially(proj, project);
  await Promise.all([...seq].map(async ([i, want]) => {
    assert.ok((await renderFrame(proj, project, i)).equals(want), `frame ${i}`);
  }));
  assert.equal(num(seq.get(0)!), 0);
  assert.equal(num(seq.get(30)!), 25);
});

test("a video-only MKV starting at +9 s: 4 s long after import, frames from its own start", async () => {
  const off = await makeCodedVideo({ fps: "25", frames: 100, container: "mkv", tsOffset: 9 });
  const proj = join(dir, "off9");
  const { project: imported } = await importMedia(proj, single({}, "m1", 1, 25, { width: W, height: H }), [off], { proxies: false, proxyHeight: 144 });
  const ref = imported.media["m1"]!;
  assert.equal(ref.info?.duration, 4);
  const project = single(imported.media, "m1", 4, 25, { width: W, height: H });
  for (const i of [0, 50, 99]) assert.equal(num(await renderFrame(proj, project, i)), i);
});

test("alpha survives: VP9 alpha WebM decoded with libvpx, VFR alpha normalised losslessly to PNG in MOV", async () => {
  const vp9 = await makeCodedVideo({ fps: "25", frames: 10, container: "webm", vp9: true, alpha: true });
  const vfrAlpha = await makeCodedVideo({ fps: "25", frames: 20, container: "mov", alpha: true, vfr: true });
  const proj = join(dir, "alpha");
  const { project: imported } = await importMedia(proj, single({}, "m1", 1, 25, { width: W, height: H }), [vp9, vfrAlpha], { proxies: false, proxyHeight: 144 });
  assert.equal(imported.media["m1"]!.normalized, undefined, "VP9 WebM is clean");
  assert.equal(imported.media["m2"]!.normalized, ".aive/normalized/m2.mov");
  assert.equal(imported.media["m2"]!.info?.hasAlpha, true);
  assert.equal(imported.media["m2"]!.info?.pixFmt, "rgba");
  const bottom = ((H - 2) * W + 4) * 4;
  for (const [id, readNum] of [["m1", (f: Buffer) => frameNumber(f, W, H, Math.floor(H / 4))], ["m2", (f: Buffer) => frameNumberRgb(f, W, H)]] as const) {
    const project = single(imported.media, id, 0.4, 25, { width: W, height: H });
    const f = await renderFrame(proj, project, 0);
    assert.deepEqual([...f.subarray(bottom, bottom + 4)], [255, 0, 0, 255], `${id}: transparent half shows the background`);
    assert.equal(readNum(f), 0, `${id}: opaque half shows the picture`);
  }
});

test("re-import of entries made before the cleanliness checks normalises and refreshes them", async () => {
  const ts = await makeCodedVideo({ fps: "25", frames: 50, container: "ts" });
  const mp4 = await makeCodedVideo({ fps: "25", frames: 50, container: "mp4" });
  const proj = join(dir, "legacy");
  const first = await importMedia(proj, single({}, "m1", 1, 25, { width: W, height: H }), [ts, mp4], { proxies: false, proxyHeight: 144 });
  const legacy: Project = structuredClone(first.project);
  for (const ref of Object.values(legacy.media)) {
    delete ref.normalized;
    for (const k of ["startTime", "videoStream", "colorMatrix", "pixFmt", "hasAlpha", "sar"] as const) delete ref.info![k];
  }
  const again = await importMedia(proj, legacy, [ts, mp4], { proxies: false, proxyHeight: 144 });
  assert.deepEqual(again.imported.map((m) => [m.reused, m.changed]), [[true, true], [true, true]]);
  assert.equal(again.project.media["m1"]!.normalized, ".aive/normalized/m1.mp4");
  assert.equal(again.project.media["m1"]!.info?.startTime, first.project.media["m1"]!.info?.startTime);
  assert.equal(again.project.media["m2"]!.normalized, undefined);
  assert.equal(again.project.media["m2"]!.info?.videoStream, 0);
  // and once refreshed, nothing changes any more
  const third = await importMedia(proj, again.project, [ts, mp4], { proxies: false, proxyHeight: 144 });
  assert.deepEqual(third.imported.map((m) => m.changed), [false, false]);
});
