/** Scene detection + index frame scan: shots at the truth cuts, thumbnails, cache, abort. */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analysisDir } from "../../../src/core/analysis.ts";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import type { MediaRef } from "../../../src/core/types.ts";
import { createSdk } from "../../../src/plugins/sdk.ts";
import { buildShots, meanAbsDiff, parseSceneLine, scan, type ScanMedia } from "../../../plugins/vision-transcript/scan.ts";
import { makeTempDir } from "../../helpers/media.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const haveTalk = fs.existsSync(TALK) && fs.existsSync(TRUTH);
const FRAME = 1 / 30;

let tmp: string;
beforeEach(async () => {
  tmp = await makeTempDir("aive-scan-");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A media argument for `file` (probed like import would), optionally with a proxy. */
async function mediaFor(ctx: PluginContext, file: string, proxy?: string): Promise<ScanMedia> {
  const info = await ctx.aive.media.probe(file);
  const ref: MediaRef = { path: file, info };
  return { id: "m1", file, ref, projectDir: tmp, ...(proxy === undefined ? {} : { proxy }) };
}

const OPTS = { sceneThreshold: 10, baseFps: 0.1, thumbWidth: 160 };

/** A small video that is red for 2 s, blue for 2 s and green for 2 s. */
async function threeColours(ctx: PluginContext): Promise<string> {
  const out = path.join(tmp, "colours.mp4");
  const src = (c: string): string[] => ["-f", "lavfi", "-i", `color=${c}:s=160x90:r=25:d=2`];
  await ctx.aive.ffmpeg.run(["-y", ...src("red"), ...src("blue"), ...src("green"), "-filter_complex", "concat=n=3:v=1:a=0", "-c:v", "libx264", "-pix_fmt", "yuv420p", out]);
  return out;
}

/** Concatenates solid-colour clips `[colour, seconds][]` into one small video; `offset` shifts its timestamps. */
async function clips(ctx: PluginContext, name: string, parts: [string, number][], offset = 0): Promise<string> {
  const out = path.join(tmp, name);
  const src = parts.flatMap(([c, d]) => ["-f", "lavfi", "-i", `color=${c}:s=160x90:r=25:d=${d}`]);
  await ctx.aive.ffmpeg.run(["-y", ...src, "-filter_complex", `concat=n=${parts.length}:v=1:a=0`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "2", ...(offset === 0 ? [] : ["-output_ts_offset", String(offset)]), out]);
  return out;
}

describe("buildShots / parseSceneLine", () => {
  test("first shot at 0 with score 100, last ends at the duration; without pixels a burst keeps its last event", () => {
    const { shots, kept } = buildShots([{ t: 10, score: 40 }, { t: 10.2, score: 30 }, { t: 20, score: 25 }], 30);
    assert.deepEqual(shots.map((s) => [s.n, s.t0, s.t1, s.score]), [[1, 0, 10.2, 100], [2, 10.2, 20, 30], [3, 20, 30, 25]]);
    assert.deepEqual(kept, [-1, 1, 2]);
  });
  test("a short first shot absorbs the boundary; a short last shot merges back", () => {
    assert.deepEqual(buildShots([{ t: 0.2, score: 50 }], 5).shots.map((s) => [s.t0, s.t1]), [[0, 5]]);
    assert.deepEqual(buildShots([{ t: 4.8, score: 50 }], 5).shots.map((s) => [s.t0, s.t1]), [[0, 5]]);
    assert.deepEqual(buildShots([], 5).shots.map((s) => [s.n, s.t0, s.t1, s.score]), [[1, 0, 5, 100]]);
  });
  test("parses scdet lines", () => {
    assert.deepEqual(parseSceneLine("[Parsed_scdet_3 @ 0x6000004b4370] lavfi.scd.score: 38.228, lavfi.scd.time: 30.033333"), { t: 30.033333, score: 38.228 });
    assert.equal(parseSceneLine("frame=  440 fps=0.0"), undefined);
  });
});

test("meanAbsDiff is 0 for equal pictures and grows with the difference", () => {
  const a = Buffer.alloc(16, 10);
  assert.equal(meanAbsDiff(a, Buffer.from(a)), 0);
  assert.equal(meanAbsDiff(a, Buffer.alloc(16, 30)), 20);
});

describe("scan on the talk fixture", { skip: haveTalk ? false : "run `node scripts/make-fixtures.mjs --talk` first" }, () => {
  const truth = haveTalk ? (JSON.parse(fs.readFileSync(TRUTH, "utf8")) as { scenes: { t0: number; t1: number }[]; duration: number }) : { scenes: [], duration: 0 };

  test("shots start at the truth cuts (+-1 frame) and nowhere else; thumbs every 10 s plus one per shot, labelled", async () => {
    const ctx = testContext({ projectDir: tmp });
    const r = await scan(ctx, await mediaFor(ctx, TALK), OPTS);
    assert.equal(r.shots.length, truth.scenes.length);
    r.shots.forEach((s, i) => {
      assert.equal(s.n, i + 1);
      assert.ok(Math.abs(s.t0 - truth.scenes[i]!.t0) <= FRAME + 1e-6, `shot ${s.n} starts at ${s.t0}, truth ${truth.scenes[i]!.t0}`);
      assert.ok(i === 0 ? s.score === 100 : s.score >= 10, `score ${s.score}`);
      assert.equal(s.t1, r.shots[i + 1]?.t0 ?? truth.duration);
    });
    // Every 10 s (18 of them) ...
    const ts = r.thumbs.map((x) => x.t);
    for (let k = 0; k < 18; k++) assert.ok(ts.includes(k * 10), `grid thumb at ${k * 10}`);
    // ... plus one 0.1-0.35 s into every later shot (the first has the grid thumb at 0), and each is labelled with the shot containing its time.
    for (const s of r.shots) assert.ok(r.thumbs.some((x) => x.shot === s.n && (s.n === 1 ? x.t === 0 : x.t >= s.t0 + 0.1 && x.t < s.t0 + 0.36)), `start thumb of shot ${s.n}`);
    for (const x of r.thumbs) {
      const s = r.shots.find((q) => x.t >= q.t0 && x.t < q.t1)!;
      assert.equal(x.shot, s.n, `thumb ${x.t}`);
      assert.ok(fs.statSync(x.path).size > 100 && x.path.startsWith(path.join(analysisDir(tmp, "m1"), "thumbs")), x.path);
      assert.deepEqual([...fs.readFileSync(x.path).subarray(1, 4)], [0x50, 0x4e, 0x47]);
    }
    assert.equal(r.thumbs.length, 18 + 5, "18 grid thumbs and one more for each of the 5 later shots");
    assert.deepEqual(ts, [...ts].sort((a, b) => a - b));
    assert.equal(fs.existsSync(path.join(analysisDir(tmp, "m1"), "thumbs.partial")), false);
  });

  test("every thumbnail shows the shot it is labelled with, also right at a cut (real frame times, not fps slots)", async () => {
    const ctx = testContext({ projectDir: tmp });
    const r = await scan(ctx, await mediaFor(ctx, TALK), { ...OPTS, baseFps: 1 }); // a grid frame lands on every cut
    const corner = (file: string): number[] => {
      const { data, width } = ctx.aive.frames.decodePng(fs.readFileSync(file));
      const i = (5 * width + 5) * 4;
      return [data[i]!, data[i + 1]!, data[i + 2]!];
    };
    const reference = new Map<number, number[]>(); // shot -> background colour of its last thumbnail (deep inside the shot)
    for (const th of r.thumbs) reference.set(th.shot, corner(th.path));
    assert.equal(reference.size, 6);
    for (const th of r.thumbs) {
      const c = corner(th.path);
      const ref = reference.get(th.shot)!;
      assert.ok(c.every((v, k) => Math.abs(v - ref[k]!) <= 12), `thumbnail at ${th.t} is labelled shot ${th.shot} but shows ${c} instead of ${ref}`);
    }
    for (const sc of truth.scenes.slice(1)) {
      const near = r.thumbs.filter((th) => Math.abs(th.t - sc.t0) < 0.5);
      assert.ok(near.length >= 2, `thumbnails around the cut at ${sc.t0}: ${near.map((x) => x.t).join(", ")}`);
    }
  });

  test("proxy scan gives the same shots; a cached rerun is instant; changed parameters recompute", async () => {
    const ctx = testContext({ projectDir: tmp });
    const proxy = path.join(tmp, "proxy.mp4");
    await ctx.aive.ffmpeg.run(["-y", "-i", TALK, "-an", "-vf", "scale=-2:180", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30", "-pix_fmt", "yuv420p", proxy]);
    const media = await mediaFor(ctx, TALK, proxy);
    const first = await scan(ctx, media, OPTS);
    assert.deepEqual(first.shots.map((s) => s.t0).map((t) => Math.round(t)), truth.scenes.map((s) => s.t0));
    for (const [i, s] of first.shots.entries()) assert.ok(Math.abs(s.t0 - truth.scenes[i]!.t0) <= FRAME + 1e-6);

    const started = Date.now();
    const again = await scan(ctx, media, OPTS);
    assert.ok(Date.now() - started < 500, `cached rerun took ${Date.now() - started} ms`);
    assert.deepEqual(again, first);

    const pngWidth = (file: string): number => fs.readFileSync(file).readUInt32BE(16);
    const more = await scan(ctx, media, { ...OPTS, baseFps: 0.2 });
    assert.equal(pngWidth(more.thumbs[0]!.path), 160);
    assert.ok(more.thumbs.length > first.thumbs.length, "a denser grid recomputes");
    const shotsFile = path.join(analysisDir(tmp, "m1"), "shots.json");
    const shotsBefore = fs.readFileSync(shotsFile, "utf8");
    const wider = await scan(ctx, media, { ...OPTS, baseFps: 0.2, thumbWidth: 96 });
    assert.equal(fs.readFileSync(shotsFile, "utf8"), shotsBefore, "thumbnail settings never rewrite the shots entry");
    assert.deepEqual(JSON.parse(shotsBefore).meta.params, { v: 2, sceneThreshold: 10, source: "proxy" });
    const thumbsMeta = JSON.parse(fs.readFileSync(path.join(analysisDir(tmp, "m1"), "thumbs.json"), "utf8")).meta;
    assert.deepEqual(thumbsMeta.params, { v: 2, sceneThreshold: 10, baseFps: 0.2, thumbWidth: 96, source: "proxy" });
    assert.equal(wider.thumbs.length, more.thumbs.length);
    assert.equal(pngWidth(wider.thumbs[0]!.path), 96, "another thumb width recomputes");
    // Scanning the source instead of the proxy is a different cache key.
    const viaSource = await scan(ctx, { ...media, proxy: undefined } as ScanMedia, { ...OPTS, baseFps: 0.2, thumbWidth: 96 });
    assert.equal(viaSource.shots.length, truth.scenes.length);
  });

  test("a cancelled scan leaves no cache entry and no partial thumbnails", async () => {
    const stop = new AbortController();
    const base = testContext({ projectDir: tmp, signal: stop.signal });
    // Cancel in the middle of the decode: as soon as the first thumbnail is being encoded.
    const sdk = base.aive;
    const ctx: PluginContext = { ...base, aive: { ...sdk, frames: { ...sdk.frames, encodePng: (...a) => (stop.abort(), sdk.frames.encodePng(...a)) } } };
    const media = await mediaFor(base, TALK);
    await assert.rejects(scan(ctx, media, OPTS), /cancel|abort/i);
    const dir = analysisDir(tmp, "m1");
    assert.equal(fs.existsSync(path.join(dir, "shots.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "thumbs.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "thumbs.partial")), false);
    assert.equal(fs.existsSync(path.join(dir, "thumbs")), false);
  });
});

describe("scan on a generated video", () => {
  test("a white flash inside a shot is not a cut; a 0.3 s insert between two shots is", async () => {
    const ctx = testContext({ projectDir: tmp });
    const opts = { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 };
    const flash = await scan(ctx, await mediaFor(ctx, await clips(ctx, "flash.mp4", [["red", 3], ["white", 0.1], ["red", 3]])), opts);
    assert.equal(flash.shots.length, 1, JSON.stringify(flash.shots));
    assert.ok(flash.thumbs.every((x) => x.shot === 1));

    const insert = await scan(ctx, await mediaFor(ctx, await clips(ctx, "insert.mp4", [["red", 2], ["green", 0.3], ["blue", 2]])), opts);
    assert.deepEqual(insert.shots.map((s) => Math.round(s.t0 * 10) / 10), [0, 2.3], "the cut is at the end of the burst");
    assert.ok(insert.thumbs.some((x) => x.shot === 2 && x.t >= 2.4 && x.t < 2.9), "start thumbnail of shot 2");
  });

  test("video that starts later than the audio (delayed video stream) keeps source time", async () => {
    const ctx = testContext({ projectDir: tmp });
    const video = await clips(ctx, "plain.mp4", [["red", 2], ["blue", 2]]);
    const file = path.join(tmp, "delayed.mp4");
    await ctx.aive.ffmpeg.run(["-y", "-f", "lavfi", "-i", "sine=d=6", "-itsoffset", "1.4", "-i", video, "-map", "1:v", "-map", "0:a", "-c:v", "copy", "-c:a", "aac", "-shortest", file]);
    const media = await mediaFor(ctx, file);
    assert.ok(Math.abs(media.ref.info!.startTime! - 1.4) < 0.05, `startTime ${media.ref.info!.startTime}`);
    const r = await scan(ctx, media, { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 });
    assert.deepEqual(r.shots.map((s) => Math.round(s.t0 * 10) / 10), [0, 2]);
  });

  test("a video with a non-zero start time is scanned in source time, with and without proxy", async () => {
    const ctx = testContext({ projectDir: tmp });
    const file = await clips(ctx, "offset.mp4", [["red", 2], ["blue", 2]], 5);
    const media = await mediaFor(ctx, file);
    assert.ok(Math.abs(media.ref.info!.startTime! - 5) < 0.01, `startTime ${media.ref.info!.startTime}`);
    const opts = { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 };
    const direct = await scan(ctx, media, opts);
    assert.deepEqual(direct.shots.map((s) => [Math.round(s.t0 * 10) / 10, Math.round(s.t1 * 10) / 10]), [[0, 2], [2, 4]]);
    const proxy = path.join(tmp, "offset-proxy.mp4");
    await ctx.aive.ffmpeg.run(["-y", "-i", file, "-c:v", "libx264", "-pix_fmt", "yuv420p", proxy]);
    const viaProxy = await scan(ctx, { ...media, proxy }, opts);
    assert.deepEqual(viaProxy.shots.map((s) => Math.round(s.t0 * 10) / 10), [0, 2]);
  });

  test("three colour shots, no proxy, thumbs inside each shot", async () => {
    const ctx = testContext({ projectDir: tmp });
    const file = await threeColours(ctx);
    const r = await scan(ctx, await mediaFor(ctx, file), { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 });
    assert.deepEqual(r.shots.map((s) => Math.round(s.t0 * 10) / 10), [0, 2, 4]);
    assert.ok(Math.abs(r.shots[2]!.t1 - 6) < 0.1);
    assert.deepEqual([...new Set(r.thumbs.map((x) => x.shot))], [1, 2, 3]);
    assert.ok(r.thumbs.some((x) => x.t === 0) && r.thumbs.some((x) => x.t === 5), "grid at 0 s .. 5 s");
    assert.equal(fs.existsSync(path.join(analysisDir(tmp, "m1"), "shots.json")), true);
  });

  test("staging folders left by dead runs are removed", async () => {
    const ctx = testContext({ projectDir: tmp });
    const stale = path.join(analysisDir(tmp, "m1"), "thumbs.partial-123-abc");
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, "t-0.png"), "x");
    await scan(ctx, await mediaFor(ctx, await threeColours(ctx)), { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 });
    assert.deepEqual(fs.readdirSync(analysisDir(tmp, "m1")).filter((n) => n.startsWith("thumbs.partial")), []);
  });

  test("a deleted thumbnail invalidates the cache", async () => {
    const ctx = testContext({ projectDir: tmp });
    const media = await mediaFor(ctx, await threeColours(ctx));
    const opts = { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 };
    const a = await scan(ctx, media, opts);
    fs.rmSync(a.thumbs[1]!.path);
    const b = await scan(ctx, media, opts);
    assert.ok(fs.existsSync(b.thumbs[1]!.path));
  });

  test("progress reaches 1 and bad options are rejected", async () => {
    const seen: number[] = [];
    const base = testContext({ projectDir: tmp });
    const ctx: PluginContext = { ...base, aive: createSdk({ validators: () => [], log: () => undefined, progress: (_l, f) => void seen.push(f) }) };
    const file = await threeColours(base);
    await scan(ctx, await mediaFor(base, file), { sceneThreshold: 10, baseFps: 1, thumbWidth: 64 });
    assert.equal(seen[0], 0);
    assert.equal(seen.at(-1), 1);
    await assert.rejects(scan(ctx, await mediaFor(base, file), { sceneThreshold: 10, baseFps: 0, thumbWidth: 64 }), /positive/);
  });
});
