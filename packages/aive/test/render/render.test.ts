/** The render pipeline end to end: frames, segment joins, audio, cache/resume, range, encoders. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { renderFrame } from "../../src/compositor/frames.ts";
import { isAiveError } from "../../src/core/errors.ts";
import { limiter } from "../../src/core/limiter.ts";
import { projectPaths } from "../../src/core/paths.ts";
import type { MediaInfo, Project, VideoTrack } from "../../src/core/types.ts";
import { detectEncoders, type EncoderInfo } from "../../src/engine/encoders.ts";
import { probe } from "../../src/engine/probe.ts";
import { renderProject, renderRange, type RenderProgress, type RenderResult } from "../../src/render/render.ts";
import { sampleAt } from "../../src/render/audio.ts";
import { concatList, EncodeError, encodeSegment, splitSegments } from "../../src/render/segments.ts";
import { groupPieces, MAX_COMMAND_CHARS, MAX_INPUTS, type AudioPiece } from "../../src/render/audio.ts";
import { frameNumber, makeTempDir, run } from "../helpers/frame-media.ts";
import { countFrames, decodeAudio, decodeFrames, makeGapAudio, makeToneVideo, meanDiff, rms, streams, tonePower } from "./helpers.ts";

const sha = async (file: string): Promise<string> => createHash("sha256").update(await readFile(file)).digest("hex");

const W = 320;
const H = 180;
const FPS = 30;
/** 12 frames per segment: joins at 12, 24, ... (none of them on a cut). */
const SEG = 0.4;
/** Mean RGB difference a correct frame stays under: measured ≤ 0.34 for correct frames, ≥ 2.0 for frames one off. */
const MATCH = 1;

let root: string;
let fileA: string; // 440 Hz stereo
let fileB: string; // 1000 Hz mono
let infoA: MediaInfo;
let infoB: MediaInfo;

/** The edit: trimmed and reordered clips, a gap, and a half-size 60 % overlay (muted) on a second track. */
function edit(): Project {
  return {
    aive: "1.0",
    output: { width: W, height: H, fps: FPS, background: "#203040" },
    media: { A: { path: fileA, info: structuredClone(infoA) }, B: { path: fileB, info: structuredClone(infoB) } },
    tracks: [
      { id: "v1", kind: "video", clips: [
        { id: "a1", media: "A", in: 2, out: 3, at: 0 }, // frames 0-30
        { id: "b1", media: "B", in: 0.5, out: 1.5, at: 1 }, // frames 30-60
        { id: "a2", media: "A", in: 0.2, out: 1.2, at: 2.5 }, // frames 75-105, after a gap 60-75
      ] },
      { id: "v2", kind: "video", clips: [
        { id: "b2", media: "B", in: 3, out: 3.8, at: 0.5, muted: true, transform: { scale: 0.5, x: 60, y: -30, opacity: 0.6 } }, // frames 15-39
      ] },
    ],
  };
}
const TOTAL = 105;

async function projectDir(name: string): Promise<string> {
  return join(root, name);
}

/** Reference frames: `renderFrame` for every output frame. */
async function reference(dir: string, project: Project, first: number, end: number): Promise<Buffer[]> {
  const limit = limiter(8);
  return Promise.all(Array.from({ length: end - first }, (_, k) => renderFrame(dir, project, first + k, { limit })));
}

/** Indexes of decoded frames that do not match the reference shifted by `offset` frames. */
function mismatches(decoded: Buffer[], ref: Buffer[], offset = 0): number[] {
  const bad: number[] = [];
  for (let i = 0; i < decoded.length; i++) {
    const r = ref[Math.min(ref.length - 1, Math.max(0, i + offset))]!;
    if (meanDiff(decoded[i]!, r) > MATCH) bad.push(i);
  }
  return bad;
}

const cacheFiles = async (dir: string): Promise<string[]> => (await readdir(projectPaths(dir).renderCache)).sort();

before(async () => {
  root = await makeTempDir("aive-render-");
  [fileA, fileB] = await Promise.all([makeToneVideo({ frames: 150, hz: 440 }), makeToneVideo({ frames: 150, hz: 1000, mono: true })]);
  [infoA, infoB] = await Promise.all([probe(fileA), probe(fileB)]);
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("segments", () => {
  it("split at multiples of the segment length counted from frame 0", () => {
    assert.deepEqual(splitSegments({ first: 0, end: 25 }, 10), [{ first: 0, end: 10 }, { first: 10, end: 20 }, { first: 20, end: 25 }]);
    assert.deepEqual(splitSegments({ first: 13, end: 31 }, 10), [{ first: 13, end: 20 }, { first: 20, end: 30 }, { first: 30, end: 31 }]);
  });
  it("range snaps to frames like clip edges and stays inside the timeline", () => {
    const p = { ...edit() };
    assert.deepEqual(renderRange(p), { first: 0, end: TOTAL });
    assert.deepEqual(renderRange(p, [1.01, 2.49]), { first: 30, end: 75 });
    assert.deepEqual(renderRange(p, [3, 99]), { first: 90, end: TOTAL });
    assert.throws(() => renderRange(p, [4, 5]), (e: unknown) => isAiveError(e) && e.code === "RANGE_INVALID");
    assert.throws(() => renderRange({ ...p, tracks: [] }), (e: unknown) => isAiveError(e) && e.code === "RENDER_EMPTY");
  });
  it("audio sample positions are exact for 1001-based rates", () => {
    assert.equal(sampleAt(30, 30), 48000);
    assert.equal(sampleAt(30000, 30000 / 1001), 48048000);
    assert.equal(sampleAt(1, 24000 / 1001), 2002);
  });
});

describe("render", () => {
  let dir: string;
  let full: RenderResult;
  let ref: Buffer[];
  let decoded: Buffer[];
  const progress: RenderProgress[] = [];

  before(async () => {
    dir = await projectDir("main");
    full = await renderProject(dir, edit(), { encoder: "cpu", quality: "high", segmentSeconds: SEG, onProgress: (p) => progress.push(p) });
    [ref, decoded] = await Promise.all([reference(dir, edit(), 0, TOTAL), decodeFrames(full.output, W, H, FPS, TOTAL)]);
  });

  it("writes an MP4 with exactly the timeline's frames and matching audio", async () => {
    assert.equal(full.output, join(dir, "renders", "main.mp4"));
    assert.equal(full.frames, TOTAL);
    assert.equal(full.encoder, "libx264");
    assert.ok(Math.abs(full.duration - 3.5) < 1e-9);
    assert.deepEqual(full.segments, { total: 9, reused: 0 });
    assert.equal(await countFrames(full.output), TOTAL);
    const s = await streams(full.output);
    const v = s.find((x) => x.codec_type === "video")!;
    const a = s.find((x) => x.codec_type === "audio")!;
    assert.equal(v.codec_name, "h264");
    assert.equal(v.r_frame_rate, "30/1");
    assert.equal(v.color_space, "bt709");
    assert.equal(v.color_range, "tv");
    assert.equal(v.color_transfer, "bt709");
    assert.equal(v.color_primaries, "bt709");
    assert.equal(a.codec_name, "aac");
    assert.equal(a.sample_rate, "48000");
    assert.equal(a.channels, 2);
    assert.ok(Math.abs(Number(a.duration) - 3.5) <= 1024 / 48000 + 1e-6, `audio duration ${a.duration}`);
    assert.ok(Math.abs(Number(v.duration) - 3.5) < 1e-6, `video duration ${v.duration}`);
  });

  it("every frame matches renderFrame, across cuts, the gap, the overlay and segment joins", () => {
    assert.deepEqual(mismatches(decoded, ref), []);
    // the base layer's frame number, read from the pixels, follows the edit
    const expected = (i: number): number | undefined => (i < 30 ? 60 + i : i < 60 ? 15 + (i - 30) : i < 75 ? undefined : 6 + (i - 75));
    for (let i = 0; i < TOTAL; i++) {
      const e = expected(i);
      if (e !== undefined) assert.equal(frameNumber(decoded[i]!, W, H, H - 10), e, `frame ${i}`);
    }
  });

  it("the check catches a one-frame shift", () => {
    for (const offset of [1, -1]) {
      const bad = mismatches(decoded, ref, offset);
      assert.ok(bad.length >= TOTAL - 15 - 4, `offset ${offset}: only ${bad.length} frames differ`); // all but the gap (and its edges)
    }
  });

  it("reports progress per phase, ending at 1", () => {
    assert.ok(progress.some((p) => p.phase === "video" && p.segments === 9));
    assert.ok(progress.some((p) => p.phase === "audio"));
    assert.equal(progress.at(-1)!.phase, "mux");
    assert.equal(progress.at(-1)!.fraction, 1);
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i]!.fraction >= progress[i - 1]!.fraction - 1e-9);
  });

  it("audio: tone of the clip on screen, switching at the cuts, silence in the gap, muted overlay silent", async () => {
    const pcm = await decodeAudio(full.output);
    const win = 480; // 10 ms
    const at = (t: number): { a: number; b: number } => ({ a: tonePower(pcm, 440, Math.round(t * 48000), win), b: tonePower(pcm, 1000, Math.round(t * 48000), win) });
    const loud = 1e-4; // a 1/8-amplitude tone gives ≈ 0.0039
    for (const t of [0.05, 0.4, 0.7, 0.95, 2.55, 3.0, 3.4]) {
      const p = at(t);
      assert.ok(p.a > loud && p.b < loud / 10, `A at ${t}: ${JSON.stringify(p)}`); // b2 (1000 Hz) is muted
    }
    for (const t of [1.05, 1.5, 1.9]) {
      const p = at(t);
      assert.ok(p.b > loud && p.a < loud / 10, `B at ${t}: ${JSON.stringify(p)}`);
    }
    assert.ok(rms(pcm, Math.round(2.02 * 48000), Math.round(0.46 * 48000)) < 1e-4, "gap is silent");
    // the cut from A to B at 1.0 s and from B to silence at 2.0 s land within one AAC frame
    const onset = (hz: number, from: number, to: number): number => {
      for (let s = Math.round(from * 48000); s < to * 48000; s += 48) if (tonePower(pcm, hz, s, 240) > loud / 2) return s / 48000;
      return Infinity;
    };
    const offsetOf = (from: number, to: number): number => {
      for (let s = Math.round(from * 48000); s < to * 48000; s += 48) if (rms(pcm, s, 240) < 1e-3) return s / 48000;
      return Infinity;
    };
    assert.ok(Math.abs(onset(1000, 0.9, 1.2) - 1.0) <= 1024 / 48000, `B starts at ${onset(1000, 0.9, 1.2)}`);
    assert.ok(Math.abs(onset(440, 2.4, 2.7) - 2.5) <= 1024 / 48000, `A starts again at ${onset(440, 2.4, 2.7)}`);
    assert.ok(Math.abs(offsetOf(1.9, 2.2) - 2.0) <= 1024 / 48000, `B stops at ${offsetOf(1.9, 2.2)}`);
    // mono B is spread to both channels at full level
    const right = await decodeAudio(full.output, 1);
    assert.ok(Math.abs(rms(right, 48000 * 1.2, 4800) / rms(pcm, 48000 * 1.2, 4800) - 1) < 0.05);
    assert.ok(Math.abs(rms(pcm, 48000 * 1.2, 4800) / rms(pcm, 48000 * 0.2, 4800) - 1) < 0.1, "mono and stereo tones have the same level");
  });

  it("a second render reuses every segment and the audio", async () => {
    const again = await renderProject(dir, edit(), { encoder: "cpu", quality: "high", segmentSeconds: SEG });
    assert.deepEqual(again.segments, { total: 9, reused: 9 });
    assert.deepEqual(again.audio, { segments: 9, reused: 9 });
    const cached = await cacheFiles(dir);
    assert.equal(cached.filter((f) => f.endsWith(".f32")).length, 0, "per-segment PCM is deleted once the AAC track is cached");
    assert.equal(cached.filter((f) => f.startsWith("aac-")).length, 1);
    assert.equal(await countFrames(again.output), TOTAL);
  });

  it("changing one clip re-renders only the segments it touches", async () => {
    const p = edit();
    (p.tracks[0] as VideoTrack).clips[2]!.transform = { scale: 0.8 }; // a2: frames 75-105 → segments [72,84) [84,96) [96,105)
    const r = await renderProject(dir, p, { encoder: "cpu", quality: "high", segmentSeconds: SEG });
    assert.deepEqual(r.segments, { total: 9, reused: 6 });
    assert.deepEqual(r.audio, { segments: 9, reused: 9 }, "a picture change keeps the audio");
    const vol = edit();
    (vol.tracks[0] as VideoTrack).clips[0]!.volume = 0.5; // a1: frames 0-30 → audio segments [0,12) [12,24) [24,36)
    const r2 = await renderProject(dir, vol, { encoder: "cpu", quality: "high", segmentSeconds: SEG });
    assert.deepEqual(r2.segments, { total: 9, reused: 9 });
    assert.deepEqual(r2.audio, { segments: 9, reused: 1 }, "audio is mixed again (its PCM was cleaned up); only the silent segment needs nothing");
    const pcm = await decodeAudio(r2.output);
    const ratio = rms(pcm, 48000 * 0.2, 9600) / rms(pcm, 48000 * 2.7, 9600);
    assert.ok(Math.abs(20 * Math.log10(ratio) + 6.02) < 0.3, `volume 0.5 gives ${20 * Math.log10(ratio)} dB`);
  });

  it("a range render matches the same frames of the full render", async () => {
    const out = join(dir, "renders", "range.mp4");
    const r = await renderProject(dir, edit(), { encoder: "cpu", quality: "high", segmentSeconds: SEG, range: [1.01, 2.7], out });
    assert.equal(r.output, out);
    assert.equal(r.frames, 81 - 30);
    // segments [30,36) and [72,81) are new; [36,48) [48,60) [60,72) come from the full render
    assert.deepEqual(r.segments, { total: 5, reused: 3 });
    assert.equal(await countFrames(out), 51);
    const frames = await decodeFrames(out, W, H, FPS, 51);
    assert.deepEqual(mismatches(frames, ref.slice(30, 81)), []);
    const pcm = await decodeAudio(out);
    assert.ok(Math.abs(pcm.length / 48000 - 1.7) <= 1024 / 48000 + 1e-3, `audio ${pcm.length / 48000} s`);
    assert.ok(tonePower(pcm, 1000, 4800, 480) > 1e-4, "starts with B");
    assert.ok(tonePower(pcm, 440, Math.round(1.6 * 48000), 480) > 1e-4, "ends with A");
  });
});

describe("render: resume and fallback", () => {
  it("an aborted render leaves no partial segment and the next render resumes", async () => {
    const dir = await projectDir("abort");
    const ctl = new AbortController();
    await assert.rejects(
      renderProject(dir, edit(), { encoder: "cpu", segmentSeconds: SEG, signal: ctl.signal, onProgress: (p) => {
        if (p.phase === "video" && p.segment === 4) ctl.abort();
      } }),
      (e: unknown) => isAiveError(e) && e.code === "RENDER_ABORTED",
    );
    const files = await cacheFiles(dir);
    assert.deepEqual(files.filter((f) => f.startsWith(".")), [], "no temp files left");
    assert.equal(files.filter((f) => f.startsWith("v-")).length, 3, "the three finished segments are kept");
    const r = await renderProject(dir, edit(), { encoder: "cpu", segmentSeconds: SEG });
    assert.deepEqual(r.segments, { total: 9, reused: 3 });
    assert.equal(await countFrames(r.output), TOTAL);
  });

  it("aborting while a segment is encoding kills it and keeps nothing of it", async () => {
    const dir = await projectDir("abort-mid");
    const ctl = new AbortController();
    await assert.rejects(
      renderProject(dir, edit(), { encoder: "cpu", segmentSeconds: 3, signal: ctl.signal, onProgress: (p) => {
        if (p.phase === "video" && p.fraction > 0.2) ctl.abort();
      } }),
      (e: unknown) => isAiveError(e) && e.code === "RENDER_ABORTED",
    );
    assert.deepEqual(await cacheFiles(dir), []);
  });

  it("temp files of a killed render are removed after an hour, fresh ones are left alone", async () => {
    const dir = await projectDir("stale");
    const cache = projectPaths(dir).renderCache;
    await mkdir(cache, { recursive: true });
    const old = join(cache, ".v-0123.mp4.tmp-1-deadbeef");
    const fresh = join(cache, ".v-4567.mp4.tmp-2-deadbeef");
    await writeFile(old, "x");
    await writeFile(fresh, "x");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    await utimes(old, twoHoursAgo, twoHoursAgo);
    await renderProject(dir, edit(), { encoder: "cpu", quality: "draft", range: [0, 0.5] });
    const files = await cacheFiles(dir);
    assert.ok(!files.includes(".v-0123.mp4.tmp-1-deadbeef"));
    assert.ok(files.includes(".v-4567.mp4.tmp-2-deadbeef"));
  });
});

describe("render: segment joins at 29.97 fps", () => {
  it("concat durations sum exactly over 360 joins", () => {
    const ranges = splitSegments({ first: 0, end: 361 * 900 }, 900); // 361 segments of 30 s
    const list = concatList(ranges, 29.97, ranges.map((_, i) => `s${i}.mp4`));
    const micros = [...list.matchAll(/^duration (\d+)\.(\d{6})$/gm)].map((m) => Number(m[1]) * 1e6 + Number(m[2]));
    assert.equal(micros.length, 361);
    const total = micros.reduce((a, b) => a + b, 0);
    assert.equal(total, Math.round((361 * 900 * 1001 * 1e6) / 30000));
    let sum = 0;
    for (let i = 0; i < micros.length; i++) {
      sum += micros[i]!;
      assert.equal(sum, Math.round(((i + 1) * 900 * 1001 * 1e6) / 30000), `join ${i + 1}`);
    }
  });

  it("many joins keep every frame on its exact time, and the reference pixels", async () => {
    const project: Project = { ...edit(), output: { width: 160, height: 90, fps: 29.97, background: "#000000" } };
    const dir = await projectDir("ntsc");
    const r = await renderProject(dir, project, { encoder: "cpu", quality: "high", segmentSeconds: 0.1 }); // 3 frames per segment
    const total = r.frames;
    assert.equal(total, 105); // 3.5 s at 29.97 rounds to 105 frames
    assert.equal(r.segments.total, 35);
    assert.equal(await countFrames(r.output), total);
    const probeOut = JSON.parse(await run(process.env["AIVE_FFPROBE"] ?? "ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=time_base:packet=pts,duration:format=duration", "-of", "json", r.output])) as {
      streams: Array<{ time_base: string }>; packets: Array<{ pts: number; duration: number }>; format: { duration: string };
    };
    const [tbNum, tbDen] = probeOut.streams[0]!.time_base.split("/").map(Number) as [number, number];
    const pts = probeOut.packets.map((p) => p.pts).sort((x, y) => x - y);
    const frameTicks = (1001 * tbDen) / (30000 * tbNum);
    assert.ok(Number.isInteger(frameTicks), `time base ${probeOut.streams[0]!.time_base}`);
    pts.forEach((p, k) => assert.equal(p - pts[0]!, k * frameTicks, `frame ${k} pts`));
    assert.ok(new Set(probeOut.packets.map((p) => p.duration)).size === 1, "uniform frame durations");
    const end = ((pts.at(-1)! - pts[0]! + frameTicks) * tbNum) / tbDen;
    assert.ok(Math.abs(end - (total * 1001) / 30000) < 1e-9, `video ends at ${end}`);
    const ref = await reference(dir, project, 0, total);
    const decoded = await decodeFrames(r.output, 160, 90, 29.97, total);
    assert.deepEqual(mismatches(decoded, ref), []);
  });
});

describe("render: audio details", () => {
  /** First time (s) in [from, to) where the 440 Hz tone is present. */
  const onset = (pcm: Float32Array, from: number, to: number): number => {
    for (let s = Math.round(from * 48000); s < to * 48000; s += 24) if (tonePower(pcm, 440, s, 240) > 5e-5) return s / 48000;
    return Infinity;
  };

  it("audio follows the video stream's origin, whichever stream starts first", async () => {
    // X: video starts 0.5 s into the container, the tone at container 1.0 s = source 0.5 s.
    // Y: audio starts 0.3 s after the video (the gap before it is silence).
    const [x, y] = await Promise.all([makeToneVideo({ frames: 60, hz: 440, videoOffset: 0.5, toneDelay: 1 }), makeToneVideo({ frames: 60, hz: 440, audioOffset: 0.3 })]);
    const project: Project = {
      aive: "1.0", output: { width: 64, height: 36, fps: FPS },
      media: { X: { path: x, info: await probe(x) }, Y: { path: y, info: await probe(y) } },
      tracks: [{ id: "v1", kind: "video", clips: [{ id: "x", media: "X", in: 0, out: 1.5, at: 0 }, { id: "y", media: "Y", in: 0, out: 1.5, at: 1.5 }] }],
    };
    const r = await renderProject(await projectDir("origin"), project, { encoder: "cpu", quality: "draft" });
    const pcm = await decodeAudio(r.output);
    const aac = 1024 / 48000;
    assert.ok(Math.abs(onset(pcm, 0, 1.4) - 0.5) <= aac, `X tone at ${onset(pcm, 0, 1.4)}`);
    assert.ok(Math.abs(onset(pcm, 1.55, 2.9) - 1.8) <= aac, `Y tone at ${onset(pcm, 1.55, 2.9)}`);
    assert.ok(Math.abs(pcm.length / 48000 - 3) <= aac + 1e-3);
    const frames = await decodeFrames(r.output, 64, 36, FPS, 90);
    assert.equal(frameNumber(frames[0]!, 64, 36), 0, "source frame 0 is the video stream's first frame");
    assert.equal(frameNumber(frames[50]!, 64, 36), 5);
  });

  it("a render with nothing audible has a silent audio track of the full length", async () => {
    const p = edit();
    for (const t of p.tracks) t.muted = true;
    const r = await renderProject(await projectDir("silent"), p, { encoder: "cpu", quality: "draft", range: [0, 1] });
    assert.deepEqual(r.audio, { segments: 1, reused: 1 });
    const pcm = await decodeAudio(r.output);
    assert.ok(Math.abs(pcm.length / 48000 - 1) <= 1024 / 48000 + 1e-3);
    assert.equal(rms(pcm, 0, pcm.length), 0);
  });

  it("many short clips in one segment are mixed in groups without gaps or double counting", async () => {
    const clips = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, media: "A", in: i / 15, out: (i + 1) / 15, at: i / 15 })); // 2 frames each
    const project: Project = { ...edit(), output: { width: 64, height: 36, fps: FPS }, tracks: [{ id: "v1", kind: "video", clips }] };
    const r = await renderProject(await projectDir("many"), project, { encoder: "cpu", quality: "draft", segmentSeconds: 10 });
    assert.equal(r.frames, 120);
    const pcm = await decodeAudio(r.output);
    const single = await decodeAudio((await renderProject(await projectDir("one"), { ...project, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c", media: "A", in: 0, out: 4, at: 0 }] }] }, { encoder: "cpu", quality: "draft" })).output);
    const ratio = rms(pcm, 4800, 48000 * 3.5) / rms(single, 4800, 48000 * 3.5);
    assert.ok(ratio > 0.95 && ratio < 1.01, `level ratio ${ratio}`);
    for (const t of [0.5, 1.6, 2.4, 3.7]) assert.ok(tonePower(pcm, 440, t * 48000, 480) > 1e-3, `tone at ${t}`);
  });
});

describe("render: audio timing", () => {
  it("a timestamp gap in the source stays silent; the audio after it is not pulled early", async () => {
    const gap = await makeGapAudio(); // 440 Hz, 48 kHz PCM in MKV, dropout 0.512-0.576 s
    const project: Project = {
      aive: "1.0", output: { width: 64, height: 36, fps: FPS },
      media: { G: { path: gap, info: await probe(gap) } },
      tracks: [{ id: "a1", kind: "audio", clips: [{ id: "g", media: "G", in: 0.2, out: 1.6, at: 0 }] }],
    };
    const r = await renderProject(await projectDir("gap"), project, { encoder: "cpu", quality: "draft" });
    const pcm = await decodeAudio(r.output);
    // in output time the dropout is 0.312-0.376 s
    assert.ok(rms(pcm, 0.325 * 48000, 0.04 * 48000) < 2e-3, `dropout is silent (rms ${rms(pcm, 0.325 * 48000, 0.04 * 48000)})`);
    let back = -1;
    for (let s = Math.round(0.33 * 48000); s < 0.45 * 48000; s += 12) if (rms(pcm, s, 48) > 0.02) { back = (s + 24) / 48000; break; }
    assert.ok(Math.abs(back - 0.376) <= 0.003, `tone resumes at ${back}`);
    assert.ok(tonePower(pcm, 440, 1.35 * 48000, 480) > 1e-3, "the end of the clip is the source's audio, not padding");
  });

  it("a continuous 44.1 kHz tone is identical across segment joins and without them", async () => {
    const project: Project = { ...edit(), output: { width: 64, height: 36, fps: 29.97 }, tracks: [{ id: "v1", kind: "video", clips: [{ id: "a", media: "A", in: 0.3, out: 3.3, at: 0 }] }] };
    const joined = await decodeAudio((await renderProject(await projectDir("joins-on"), project, { encoder: "cpu", quality: "draft", segmentSeconds: 0.2 })).output);
    const whole = await decodeAudio((await renderProject(await projectDir("joins-off"), project, { encoder: "cpu", quality: "draft", segmentSeconds: 10 })).output);
    assert.equal(joined.length, whole.length);
    let max = 0;
    for (let i = 0; i < whole.length; i++) max = Math.max(max, Math.abs(joined[i]! - whole[i]!));
    assert.ok(max < 1e-4, `largest difference ${max}`);
  });

  it("pieces are grouped by input count and command length", () => {
    const long = join(root, "x".repeat(240), "media.mp4");
    const pieces: AudioPiece[] = Array.from({ length: 100 }, (_, i) => ({
      clipId: `c${i}`, file: long, identity: "id", sampleRate: 44100, channels: 2, shift: 48000 * i, at: 480 * i, length: 480, fadeIn: true, fadeOut: true, volume: 0.5,
    }));
    const groups = groupPieces(pieces, 48000, join(root, "out.f32"));
    assert.equal(groups.flat().length, 100);
    for (const g of groups) {
      assert.ok(g.length <= MAX_INPUTS);
      assert.ok(g.length > 1);
    }
    assert.ok(groups.length >= 4, `${groups.length} groups`);
    assert.ok(MAX_COMMAND_CHARS < 32_767);
  });
});

describe("render: safety", () => {
  it("refuses an output that would overwrite a source, the project file or .aive/", async () => {
    const dir = await projectDir("guard");
    await mkdir(join(dir, "media"), { recursive: true });
    const copy = join(dir, "media", "a.mp4");
    await copyFile(fileA, copy);
    const before = await sha(copy);
    const project: Project = { ...edit(), media: { A: { path: "media/a.mp4", info: structuredClone(infoA) } }, tracks: [{ id: "v1", kind: "video", clips: [{ id: "a", media: "A", in: 0, out: 1, at: 0 }] }] };
    await writeFile(projectPaths(dir).file, JSON.stringify(project));
    const outs = [copy, projectPaths(dir).file, join(dir, ".aive", "x.mp4"), join(dir, "media", "..", "media", "a.mp4")];
    if (process.platform === "darwin" || process.platform === "win32") outs.push(join(dir, "MEDIA", "A.MP4"));
    for (const out of outs) {
      await assert.rejects(renderProject(dir, project, { encoder: "cpu", out }), (e: unknown) => isAiveError(e) && e.code === "OUTPUT_INVALID", out);
    }
    assert.equal(await sha(copy), before, "the source is untouched");
    const ok = await renderProject(dir, project, { encoder: "cpu", quality: "draft", out: join(dir, "media", "edit.mp4") });
    assert.equal(await countFrames(ok.output), 30);
  });

  it("a source changed on disk is re-probed; a stale normalized copy is refused", async () => {
    const dir = await projectDir("changed");
    await mkdir(join(dir, "media"), { recursive: true });
    const file = join(dir, "media", "m.mp4");
    await copyFile(fileA, file);
    const project: Project = { ...edit(), output: { width: 64, height: 36, fps: FPS }, media: { M: { path: "media/m.mp4", info: await probe(file) } },
      tracks: [{ id: "v1", kind: "video", clips: [{ id: "m", media: "M", in: 0, out: 1, at: 0 }] }] };
    const first = await renderProject(dir, project, { encoder: "cpu", quality: "draft" });
    assert.ok(tonePower(await decodeAudio(first.output), 440, 24000, 480) > 1e-3);
    await copyFile(fileB, file); // other content (1000 Hz, mono) under the same name; the project still has A's info
    const second = await renderProject(dir, project, { encoder: "cpu", quality: "draft" });
    assert.deepEqual(second.segments, { total: 1, reused: 0 });
    const pcm = await decodeAudio(second.output);
    assert.ok(tonePower(pcm, 1000, 24000, 480) > 1e-3 && tonePower(pcm, 440, 24000, 480) < 1e-5, "the new file's audio");

    const norm = join(dir, "media", "norm.mp4");
    await copyFile(fileA, norm);
    const orig = join(dir, "media", "orig.mp4");
    await copyFile(fileA, orig);
    const withCopy: Project = { ...project, media: { M: { path: "media/orig.mp4", normalized: "media/norm.mp4", info: await probe(norm, { fingerprint: (await probe(orig)).fingerprint }) } } };
    await renderProject(dir, withCopy, { encoder: "cpu", quality: "draft" });
    await copyFile(fileB, orig);
    await assert.rejects(renderProject(dir, withCopy, { encoder: "cpu", quality: "draft" }), (e: unknown) => isAiveError(e) && e.code === "MEDIA_CHANGED");
  });

  it("two renders of one project at the same time share the cache safely", async () => {
    const dir = await projectDir("concurrent");
    const opts = { encoder: "cpu" as const, quality: "draft" as const, segmentSeconds: SEG };
    const [a, b] = await Promise.all([
      renderProject(dir, edit(), { ...opts, out: join(dir, "renders", "a.mp4") }),
      renderProject(dir, edit(), { ...opts, out: join(dir, "renders", "b.mp4") }),
    ]);
    assert.equal(await countFrames(a.output), TOTAL);
    assert.equal(await countFrames(b.output), TOTAL);
    const files = await cacheFiles(dir);
    assert.deepEqual(files.filter((f) => f.startsWith(".")), []);
    assert.equal(files.filter((f) => f.startsWith("v-")).length, 9);
    assert.equal(files.filter((f) => f.startsWith("aac-")).length, 1);
    const c = await renderProject(dir, edit(), { ...opts, out: join(dir, "renders", "c.mp4") });
    assert.deepEqual(c.segments, { total: 9, reused: 9 });
  });
});

describe("render: encoder fallback", () => {
  const hwKind = process.platform === "darwin" ? "videotoolbox" : "nvenc";
  const savedHome = process.env["AIVE_HOME"];
  let cpu: EncoderInfo[] = [];
  before(async () => {
    cpu = (await detectEncoders()).filter((e) => e.kind === "cpu");
    process.env["AIVE_HOME"] = join(root, "home"); // the failure memory of these tests stays out of the real home
  });
  after(() => {
    if (savedHome === undefined) delete process.env["AIVE_HOME"];
    else process.env["AIVE_HOME"] = savedHome;
  });

  it("auto: a hardware encoder failing on the first segment falls back to the CPU encoder, and is remembered", async () => {
    const dir = await projectDir("fallback");
    const broken: EncoderInfo = { kind: hwKind, codec: "h264", name: "h264_missing_hw_encoder", hardware: true };
    const detect = async (): Promise<EncoderInfo[]> => [broken, ...cpu];
    const r = await renderProject(dir, edit(), { encoder: "auto", segmentSeconds: 1, range: [0, 1], detectEncoders: detect });
    assert.equal(r.encoder, "libx264");
    assert.equal(r.encoderFallback?.from, "h264_missing_hw_encoder");
    assert.equal(r.encoderFallback?.to, "libx264");
    assert.equal(await countFrames(r.output), 30);
    const again = await renderProject(dir, edit(), { encoder: "auto", segmentSeconds: 1, range: [0, 1], detectEncoders: detect });
    assert.equal(again.encoder, "libx264");
    assert.equal(again.encoderFallback, undefined, "auto starts with the CPU encoder now");
    assert.deepEqual(again.segments, { total: 1, reused: 1 });
  });

  it("an explicitly chosen encoder that fails is an error, not a fallback", async () => {
    const dir = await projectDir("explicit");
    const broken: EncoderInfo = { kind: hwKind, codec: "h264", name: "h264_missing_hw_encoder_2", hardware: true };
    await assert.rejects(
      renderProject(dir, edit(), { encoder: hwKind, range: [0, 1], detectEncoders: async () => [broken, ...cpu] }),
      (e: unknown) => isAiveError(e) && e.code === "ENCODE_FAILED" && /--encoder/.test(e.hint),
    );
  });

  it("auto: a hardware failure on a later segment re-renders the whole video on the CPU", async () => {
    const dir = await projectDir("late-failure");
    const flaky: EncoderInfo = { kind: hwKind, codec: "h264", name: "h264_flaky_hw", hardware: true };
    let hwCalls = 0;
    let cpuCalls = 0;
    const seam: typeof encodeSegment = async (jobs, settings, out, o) => {
      if (!settings.encoder.hardware) {
        cpuCalls++;
        return encodeSegment(jobs, settings, out, o);
      }
      if (++hwCalls === 2) throw new EncodeError("ENCODE_FAILED", "Encoder h264_flaky_hw failed: device lost", "hint");
      return encodeSegment(jobs, { ...settings, encoder: cpu[0]! }, out, o); // stands in for the hardware encoder
    };
    const r = await renderProject(dir, edit(), { encoder: "auto", segmentSeconds: 1, detectEncoders: async () => [flaky, ...cpu], encodeSegment: seam });
    assert.equal(hwCalls, 2);
    assert.equal(cpuCalls, 4, "all four segments are encoded again by the CPU encoder");
    assert.deepEqual(r.segments, { total: 4, reused: 0 });
    assert.equal(r.encoder, "libx264");
    assert.equal(r.encoderFallback?.from, "h264_flaky_hw");
    assert.equal(await countFrames(r.output), TOTAL);
  });
});

describe("render: frame-count check", () => {
  let cpu: EncoderInfo[] = [];
  before(async () => {
    cpu = (await detectEncoders()).filter((e) => e.kind === "cpu");
  });
  /** A count function that reports `bad` for the first `wrong` calls, then the real count. */
  const miscount = (wrong: number, bad: number): { count: (file: string) => Promise<number>; calls: () => number } => {
    let calls = 0;
    return { count: async (file) => (++calls <= wrong ? bad : countFrames(file)), calls: () => calls };
  };

  it("a segment that came out one frame short is encoded once more; a second miss is ENCODE_FAILED", async () => {
    const once = miscount(1, TOTAL - 1);
    const dir = await projectDir("count-once");
    const seam: typeof encodeSegment = (jobs, settings, out, o) => encodeSegment(jobs, settings, out, { ...o, countFrames: once.count });
    const frames: number[] = [];
    const r = await renderProject(dir, edit(), { encoder: "cpu", quality: "draft", segmentSeconds: 10, encodeSegment: seam, onProgress: (p) => frames.push(p.fraction) });
    assert.equal(once.calls(), 2, "the segment was encoded twice");
    assert.equal(await countFrames(r.output), TOTAL);
    assert.ok(frames.every((f, i) => i === 0 || f >= frames[i - 1]!), "progress never goes back on the retry");

    const always = miscount(9, TOTAL - 4);
    const failing: typeof encodeSegment = (jobs, settings, out, o) => encodeSegment(jobs, settings, out, { ...o, countFrames: always.count });
    await assert.rejects(
      renderProject(await projectDir("count-twice"), edit(), { encoder: "cpu", segmentSeconds: 10, encodeSegment: failing, detectEncoders: async () => cpu }),
      (e: unknown) => e instanceof EncodeError && e.code === "ENCODE_FAILED" && e.details?.["written"] === TOTAL - 4 && e.details["attempt"] === 2,
    );
    assert.equal(always.calls(), 2, "exactly two attempts");
  });
});

describe("render: hardware and H.265", () => {
  const darwin = process.platform === "darwin";
  let encoders: EncoderInfo[] = [];
  before(async () => {
    encoders = await detectEncoders();
  });
  for (const [codec, name, tag] of [["h264", "h264_videotoolbox", "avc1"], ["h265", "hevc_videotoolbox", "hvc1"]] as const) {
    it(`VideoToolbox ${codec} renders a playable file`, { skip: !darwin && "macOS only" }, async (t) => {
      if (!encoders.some((e) => e.name === name)) return t.skip(`${name} not available`);
      const dir = await projectDir(`vt-${codec}`);
      const r = await renderProject(dir, edit(), { encoder: "videotoolbox", codec, quality: "medium", segmentSeconds: 1 });
      assert.equal(r.encoder, name);
      assert.equal(await countFrames(r.output), TOTAL);
      const v = (await streams(r.output)).find((s) => s.codec_type === "video")!;
      assert.equal(v.codec_tag_string, tag);
      const frames = await decodeFrames(r.output, W, H, FPS, TOTAL);
      assert.equal(frameNumber(frames[45]!, W, H, H - 10), 30, "picture survives");
    });
  }
  for (const [codec, name] of [["h264", "h264_videotoolbox"], ["h265", "hevc_videotoolbox"]] as const) {
    // Regression: a VideoToolbox segment once came out 896 frames instead of 900. Lengths that are not a GOP
    // multiple, moving content and every quality must give exactly one packet per frame, with no CPU fallback.
    it(`VideoToolbox ${codec}: exact frame count for every quality, without fallback`, { skip: !darwin && "macOS only" }, async (t) => {
      const enc = encoders.find((e) => e.name === name);
      if (!enc) return t.skip(`${name} not available`);
      for (const [quality, range] of [["high", [0, 3.5]], ["medium", [0.4, 3.1]], ["draft", [0, 1.1]]] as const) {
        const dir = await projectDir(`vt-count-${codec}-${quality}`);
        const r = await renderProject(dir, edit(), { encoder: "videotoolbox", codec, quality, segmentSeconds: 30, range: [...range] });
        const expected = Math.round(range[1] * FPS) - Math.round(range[0] * FPS);
        assert.equal(r.encoder, name);
        assert.equal(r.encoderFallback, undefined, `${quality}: no fallback to the CPU`);
        assert.equal(r.frames, expected);
        assert.equal(await countFrames(r.output), expected, `${quality}: frames in the file`);
      }
    });
  }
  it("libx265 renders hvc1-tagged H.265", async (t) => {
    if (!encoders.some((e) => e.name === "libx265")) return t.skip("libx265 not available");
    const dir = await projectDir("x265");
    const r = await renderProject(dir, edit(), { encoder: "cpu", codec: "h265", quality: "draft", segmentSeconds: 1, range: [0, 1.5] });
    assert.equal(r.encoder, "libx265");
    assert.equal(await countFrames(r.output), 45);
    const v = (await streams(r.output)).find((s) => s.codec_type === "video")!;
    assert.equal(v.codec_name, "hevc");
    assert.equal(v.codec_tag_string, "hvc1");
  });
});
