/**
 * Phase 1 acceptance test (SPEC §15): "Claude can trim and reorder a 3-hour source into an MP4 via the JSON
 * file and see frames of the result." Drives the real CLI as a subprocess, exactly as Claude would, and then
 * checks the rendered MP4 against the 3-hour source with independent ffmpeg decodes (picture and sound).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { frameCount } from "../../src/core/timeline.ts";
import type { Clip, Project } from "../../src/core/types.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "../cli/cli-helpers.ts";
import {
  decodeAudio, decodeOutputFrame, decodePicture, decodeSourceFrame, dominantOf, ffprobeJson, meanAbsDiff, readFrameId, zeroCrossingHz,
} from "./phase1-helpers.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = join(ROOT, ".dev", "fixtures", "long-3h.mp4");
const FPS = 30;
const W = 1280;
const H = 720;
const RATE = 48000;

/** The three clips: source ranges far apart and out of order, the last one not frame-aligned. */
const CLIPS = [
  { id: "c1", in: 2 * 3600 + 40 * 60, out: 2 * 3600 + 40 * 60 + 20, at: 0 }, // 2:40:00 - 2:40:20, tone block 16 = 1100 Hz
  { id: "c2", in: 5 * 60, out: 5 * 60 + 10, at: 20 }, //                       0:05:00 - 0:05:10, block 0 = 300 Hz
  { id: "c3", in: 5400.5, out: 5415.25, at: 30 }, //                           1:30:00.500 - 1:30:15.250, block 9 = 750 Hz
];
const TOTAL = 44.75;
const toneOf = (sourceSeconds: number): number => 300 + 50 * Math.floor(sourceSeconds / 600);
const ALL_TONES = Array.from({ length: 19 }, (_, i) => 300 + 50 * i);

/** Where a frame of the final timeline comes from: the clip, and the source time it shows. */
interface Placement { clip: string; sourceTime: number }

/** The expected layout after `move c3 --before c1`: c3, c1, c2 back to back from 0. Frame i shows source `in + (i - firstFrame)/fps`. */
function expectedLayout(order: string[]): { id: string; first: number; end: number; in: number; out: number; at: number }[] {
  let at = 0;
  return order.map((id) => {
    const c = CLIPS.find((x) => x.id === id)!;
    const len = c.out - c.in;
    const placed = { id, first: Math.floor(at * FPS + 0.5), end: Math.floor((at + len) * FPS + 0.5), in: c.in, out: c.out, at };
    at += len;
    return placed;
  });
}

/** Source placement of output frame `i` for a given clip order. */
function placementOf(order: string[], i: number): Placement {
  const c = expectedLayout(order).find((x) => i >= x.first && i < x.end);
  assert.ok(c, `frame ${i} lies outside the timeline`);
  return { clip: c.id, sourceTime: c.in + (i - c.first) / FPS };
}

/** Runs the fixture generator; it regenerates the files (about 90 s) only when they are missing or from an older version. */
function makeFixture(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "scripts", "make-fixtures.mjs")], { cwd: ROOT, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`make-fixtures exited with ${code}`))));
  });
}

describe("Phase 1 acceptance: trim and reorder a 3-hour source, render, look at frames", { timeout: 15 * 60_000 }, () => {
  let sb: Sandbox;
  let dir: string;
  let mp4 = "";
  const timings: [string, number][] = [];
  let videoTags: { transfer?: string; primaries?: string } = {};
  const cli = (args: string[]) => runCli(sb, args, dir);
  const readProject = async (): Promise<Project> => JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project;
  /** Runs `fn`, records its wall time under `label`. */
  async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try { return await fn(); } finally { timings.push([label, (performance.now() - t0) / 1000]); }
  }
  /** Runs a CLI command with `--json`, asserts success and returns its data. */
  async function json(args: string[], label = args[0]!): Promise<Record<string, unknown>> {
    const r = await timed(label, () => cli([...args, "--json"]));
    assert.equal(r.code, 0, `aive ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
    return jsonData(r) as Record<string, unknown>;
  }
  /** Clips of the `v1` track (narrowed from the Track union). */
  const v1Clips = (p: Project): Clip[] => {
    const track = p.tracks.find((x) => x.id === "v1");
    assert.ok(track && track.kind !== "graphics", "v1 is a video track");
    return track.clips;
  };
  const clipOrder = async (): Promise<string[]> => v1Clips(await readProject()).toSorted((a, b) => a.at - b.at).map((c) => c.id);

  before(async () => {
    sb = await makeSandbox();
    dir = join(sb.work, "demo");
    await makeFixture(); // skips quickly when .dev/fixtures is up to date (frame-id strip version)
  });
  after(async () => {
    await removeSandbox(sb);
  });

  it("1. new + import --no-proxy: a 3-hour, constant-rate media entry", async (t) => {
    const r = await timed("new", () => runCli(sb, ["new", "demo", "--json"]));
    assert.equal(r.code, 0, r.stderr);
    const data = await json(["import", FIXTURE, "--no-proxy"], "import");
    const m = (data["imported"] as { id: string; duration: number; normalized: unknown; proxy: unknown }[])[0]!;
    assert.equal(m.id, "m1");
    assert.ok(Math.abs(m.duration - 10800) <= 0.05, `duration ${m.duration}`);
    assert.equal(m.normalized, null);
    assert.equal(m.proxy, "skipped");
    const info = (await readProject()).media["m1"]!.info!;
    assert.equal(info.vfr, false);
    assert.ok(Math.abs(info.duration - 10800) <= 0.05);
    t.diagnostic(`import took ${timings.find(([l]) => l === "import")![1].toFixed(2)} s`);
  });

  it("1b. aive frames --media looks at the source before any clip exists (1:30:00 into the 3-hour file)", async () => {
    const data = await json(["frames", "--media", "m1", "1:30:00", "--width", "160"], "frames --media");
    const frames = data["frames"] as { t: number; path: string }[];
    assert.equal(data["media"], "m1");
    assert.deepEqual(frames.map((f) => f.t), [5400]);
    assert.match(frames[0]!.path, /media-m1-005400000\.png$/);
    assert.equal((await readFile(frames[0]!.path)).readUInt32BE(16), 160);
  });

  it("2. editing project.aive.json directly, then validate saves a Manual edit version", async (t) => {
    const p = await readProject();
    p.output = { width: W, height: H, fps: FPS };
    const v1 = p.tracks.find((x) => x.id === "v1");
    assert.ok(v1 && v1.kind === "video");
    v1.clips = CLIPS.map((c) => ({ id: c.id, media: "m1", in: c.in, out: c.out, at: c.at }));
    await writeFile(join(dir, "project.aive.json"), `${JSON.stringify(p, null, 2)}\n`);
    const data = await json(["validate"]);
    assert.equal(data["valid"], true, JSON.stringify(data));
    assert.deepEqual(data["errors"], []);
    const saved = data["saved"] as { version: number; message: string };
    assert.match(saved.message, /Manual edit/);
    assert.equal(saved.version, 3);
    assert.deepEqual(await clipOrder(), ["c1", "c2", "c3"]);
    t.diagnostic(`validate took ${timings.find(([l]) => l === "validate")![1].toFixed(2)} s`);
  });

  it("3. aive cut move c3 --before c1 reorders; history and changelog show both versions with what and why", async () => {
    const data = await json(["cut", "move", "c3", "--before", "c1", "--why", "test reorder"], "cut move");
    assert.equal(data["changed"], true);
    assert.deepEqual(await clipOrder(), ["c3", "c1", "c2"]);
    const p = await readProject();
    const v1 = v1Clips(p);
    const at = (id: string) => v1.find((c) => c.id === id)!.at;
    assert.deepEqual([at("c3"), at("c1"), at("c2")], [0, 14.75, 34.75], "clips are packed back to back");

    const hist = (await json(["history"])) as { versions: { n: number; message: string; why?: string; source: string }[] };
    const top = hist.versions.slice(0, 2);
    assert.deepEqual(top.map((v) => v.n), [4, 3]);
    assert.match(top[0]!.message, /Moved c3 before c1/);
    assert.equal(top[0]!.why, "test reorder");
    assert.match(top[1]!.message, /^Manual edit: /);

    const changelog = await readFile(join(dir, "aive", "changelog.md"), "utf8");
    assert.match(changelog, /## v3 .*\nWhat: Manual edit: /);
    assert.match(changelog, /## v4 .*\nWhat: Moved c3 before c1.*\nWhy: test reorder/);
  });

  it("4. render: H.264 1280x720, exactly frameCount frames, AAC with matching duration, bt709 tags", async (t) => {
    const data = await json(["render"]);
    mp4 = data["output"] as string;
    await stat(mp4);
    const expectedFrames = frameCount(TOTAL, FPS);
    assert.equal(expectedFrames, 1343);
    assert.equal(data["frames"], expectedFrames);
    const reuse = data["segments"] as { total: number; reused: number };
    t.diagnostic(`first render: ${timings.find(([l]) => l === "render")![1].toFixed(2)} s, encoder ${String(data["encoder"])}, segments ${JSON.stringify(reuse)}, audio ${JSON.stringify(data["audio"])}`);

    const probe = await ffprobeJson<{ streams: Record<string, string>[]; format: { duration: string } }>([
      "-count_frames", "-show_entries",
      "stream=index,codec_type,codec_name,width,height,pix_fmt,r_frame_rate,color_range,color_space,color_transfer,color_primaries,duration,nb_read_frames,sample_rate,channels:format=duration",
      mp4,
    ]);
    const v = probe.streams.find((s) => s["codec_type"] === "video")!;
    const a = probe.streams.find((s) => s["codec_type"] === "audio")!;
    t.diagnostic(`ffprobe video: ${JSON.stringify(v)}`);
    t.diagnostic(`ffprobe audio: ${JSON.stringify(a)}; format duration ${probe.format.duration}`);
    assert.equal(v["codec_name"], "h264");
    assert.equal(Number(v["width"]), W);
    assert.equal(Number(v["height"]), H);
    assert.equal(v["r_frame_rate"], "30/1");
    assert.equal(Number(v["nb_read_frames"]), expectedFrames, "decoded frame count");
    assert.equal(v["color_space"], "bt709");
    assert.equal(v["color_range"], "tv");
    videoTags = { transfer: v["color_transfer"], primaries: v["color_primaries"] };
    assert.equal(a["codec_name"], "aac");
    assert.equal(Number(a["sample_rate"]), RATE);
    const videoDur = expectedFrames / FPS;
    assert.ok(Math.abs(Number(a["duration"]) - videoDur) <= 0.05, `audio ${a["duration"]} s vs video ${videoDur} s`);
    assert.ok(Math.abs(Number(v["duration"]) - videoDur) <= 0.05, `video stream ${v["duration"]} s vs ${videoDur} s`);
    assert.ok(Math.abs(Number(probe.format.duration) - videoDur) <= 0.05, `container ${probe.format.duration} s`);
  });

  it("4b. the output also carries bt709 transfer and primaries tags", () => {
    assert.deepEqual(videoTags, { transfer: "bt709", primaries: "bt709" });
  });

  it("5. picture: every rendered frame is exactly the mapped source frame", async (t) => {
    const order = ["c3", "c1", "c2"];
    const layout = expectedLayout(order);
    assert.deepEqual(layout.map((c) => [c.first, c.end]), [[0, 443], [443, 1043], [1043, 1343]]);
    // first/last frames, one before/after each cut, and a middle frame of every clip
    const frames = [0, 1, 221, 441, 442, 443, 444, 700, 1041, 1042, 1043, 1044, 1200, 1342];
    const lines: string[] = [];
    let worstMean = 0;
    for (const i of frames) {
      const { clip, sourceTime } = placementOf(order, i);
      const expectedId = Math.round(sourceTime * FPS);
      const rendered = await decodeOutputFrame(mp4, i, W, H);
      const expected = await decodeSourceFrame(FIXTURE, sourceTime, W, H, FPS);
      // the independent source decode must itself show the frame it was asked for (guards the reference)
      assert.equal(readFrameId(expected, W, H), expectedId, `reference decode at source ${sourceTime}`);
      const id = readFrameId(rendered, W, H);
      const mean = meanAbsDiff(rendered, expected);
      worstMean = Math.max(worstMean, mean);
      lines.push(`output frame ${String(i).padStart(4)} (${clip}): source frame id ${id}, expected ${expectedId} (source ${sourceTime.toFixed(4)} s); whole-picture mean diff ${mean.toFixed(3)}`);
      assert.equal(id, expectedId, `output frame ${i} shows source frame ${id}, expected ${expectedId}`);
    }
    for (const l of lines) t.diagnostic(l);
    t.diagnostic(`all ${frames.length} checked frames carry the exact expected source frame id; worst whole-picture mean diff ${worstMean.toFixed(3)} (secondary check, limit ${MATCH_MAX})`);
    assert.ok(worstMean < MATCH_MAX, `whole-picture mean diff ${worstMean} >= ${MATCH_MAX}`);
  });

  it("6. sound: each clip carries the tone of its source time block", async (t) => {
    const pcm = await decodeAudio(mp4, RATE);
    t.diagnostic(`decoded ${(pcm.length / RATE).toFixed(3)} s of audio`);
    const layout = expectedLayout(["c3", "c1", "c2"]);
    for (const c of layout) {
      const mid = c.at + (c.out - c.in) / 2;
      const [from, to] = [mid - 0.5, mid + 0.5];
      const expectedHz = toneOf(c.in + (mid - c.at));
      const goertzelHz = dominantOf(pcm, RATE, from, to, ALL_TONES);
      const zc = zeroCrossingHz(pcm, RATE, from, to);
      t.diagnostic(`${c.id} (source ${c.in} s, middle at ${mid.toFixed(2)} s): expected ${expectedHz} Hz, Goertzel ${goertzelHz} Hz, zero-crossing ${zc.toFixed(1)} Hz`);
      assert.equal(goertzelHz, expectedHz, `${c.id} Goertzel`);
      assert.ok(Math.abs(zc - expectedHz) < 3, `${c.id} zero-crossing ${zc} vs ${expectedHz}`);
    }
    // the order is audible too: shortly after each cut the new clip's tone is already there (50 ms of margin)
    for (const c of layout.slice(1)) {
      const hz = dominantOf(pcm, RATE, c.at + 0.1, c.at + 0.3, ALL_TONES);
      assert.equal(hz, toneOf(c.in), `${c.id} right after its cut`);
    }
  });

  it("7. aive frames shows what the MP4 contains (just before and after each cut)", async (t) => {
    const idx = [0, 442, 443, 444, 1042, 1043, 1342];
    const times = idx.map((i) => (i / FPS + 0.002).toFixed(4)); // just inside each frame interval (the last frame ends a hair after the timeline)
    const data = await json(["frames", times.join(","), "--width", "640"], "frames");
    const frames = data["frames"] as { t: number; frame: number; path: string; beyondEnd: boolean }[];
    assert.deepEqual(frames.map((f) => f.frame), idx);
    assert.ok(frames.every((f) => !f.beyondEnd));
    const diffs: number[] = [];
    const order = ["c3", "c1", "c2"];
    for (const f of frames) {
      await stat(f.path);
      const png = await readFile(f.path);
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      assert.equal(png.readUInt32BE(16), 640);
      assert.equal(png.readUInt32BE(20), 360);
      const fromPng = await decodePicture(f.path);
      const expectedId = Math.round(placementOf(order, f.frame).sourceTime * FPS);
      const pngId = readFrameId(fromPng, 640, 360);
      const fromMp4 = await decodeOutputFrame(mp4, f.frame, 640, 360);
      const mp4Id = readFrameId(fromMp4, 640, 360);
      const d = meanAbsDiff(fromPng, fromMp4);
      diffs.push(d);
      t.diagnostic(`frames ${f.frame} (t=${f.t}): PNG shows source frame ${pngId}, MP4 shows ${mp4Id}, expected ${expectedId}; PNG vs MP4 mean diff ${d.toFixed(3)}`);
      assert.equal(pngId, expectedId, `PNG for output frame ${f.frame}`);
      assert.equal(mp4Id, expectedId, `MP4 for output frame ${f.frame}`);
      assert.ok(d < PNG_MAX, `frame ${f.frame}: PNG differs from the MP4 by ${d}`);
    }
    t.diagnostic(`frames took ${timings.find(([l]) => l === "frames")![1].toFixed(2)} s for ${idx.length} frames; worst PNG-vs-MP4 mean diff ${Math.max(...diffs).toFixed(3)}`);
  });

  it("8. undo returns to the original order; the second render reuses cached segments", async (t) => {
    const undo = await json(["undo"]);
    assert.deepEqual(await clipOrder(), ["c1", "c2", "c3"], JSON.stringify(undo));
    const again = await json(["render"], "render after undo");
    const second = again["output"] as string;
    assert.notEqual(second, mp4, "undo is a new version, so the file name differs");
    assert.equal(again["frames"], 1343);
    t.diagnostic(`render after undo: ${timings.find(([l]) => l === "render after undo")![1].toFixed(2)} s, segments ${JSON.stringify(again["segments"])}, audio ${JSON.stringify(again["audio"])}`);

    // the undone render really has c1 first: 1100 Hz at 10 s, 300 Hz at 25 s, 750 Hz at 37 s
    const pcm = await decodeAudio(second, RATE);
    assert.equal(dominantOf(pcm, RATE, 9.5, 10.5, ALL_TONES), 1100);
    assert.equal(dominantOf(pcm, RATE, 24.5, 25.5, ALL_TONES), 300);
    assert.equal(dominantOf(pcm, RATE, 37, 38, ALL_TONES), 750);
    const first = await decodeOutputFrame(second, 0, W, H);
    assert.equal(readFrameId(first, W, H), Math.round(CLIPS[0]!.in * FPS), "first frame is c1's first source frame");
    const lastOfC1 = await decodeOutputFrame(second, 599, W, H);
    assert.equal(readFrameId(lastOfC1, W, H), Math.round(CLIPS[0]!.in * FPS) + 599, "c1's last frame");
    const firstOfC2 = await decodeOutputFrame(second, 600, W, H);
    assert.equal(readFrameId(firstOfC2, W, H), Math.round(CLIPS[1]!.in * FPS), "c2 follows c1");

    // nothing changed since: a third render reuses everything
    const third = await json(["render"], "render unchanged");
    t.diagnostic(`unchanged re-render: ${timings.find(([l]) => l === "render unchanged")![1].toFixed(2)} s, segments ${JSON.stringify(third["segments"])}, audio ${JSON.stringify(third["audio"])}`);
    const seg = third["segments"] as { total: number; reused: number };
    assert.equal(seg.reused, seg.total, "an unchanged project renders entirely from the cache");
  });

  it("timings", (t) => {
    for (const [label, s] of timings) t.diagnostic(`${label.padEnd(20)} ${s.toFixed(2)} s`);
    t.diagnostic(`total ${timings.reduce((n, [, s]) => n + s, 0).toFixed(1)} s in aive commands`);
  });

  after(async () => {
    await rm(join(dir, "renders"), { recursive: true, force: true }).catch(() => undefined);
  });
});

/** Secondary check: mean absolute byte difference (0-255) allowed between a rendered frame and the independently decoded, scaled source frame. */
const MATCH_MAX = 3;
/** Allowed mean difference between an `aive frames` PNG and the MP4 frame scaled to the same size. */
const PNG_MAX = 4;
