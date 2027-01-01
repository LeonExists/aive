import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { planLayer, type LayerPlan } from "../../src/compositor/geometry.ts";
import { openVideoReader, pairFrames, readFrameAt, readerArgs, selectTolerance, showinfoLog, type VideoSource } from "../../src/compositor/reader.ts";
import { isAiveError } from "../../src/core/errors.ts";
import { clipSourceTime } from "../../src/core/timeline.ts";
import type { MediaInfo } from "../../src/core/types.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { probe } from "../../src/engine/probe.ts";
import { expectedFrame, frameNumber, frameTimes, makeCodedVideo, makeTempDir, type CodedVideoOptions } from "../helpers/frame-media.ts";
import { PassThrough } from "node:stream";

let dir: string;
before(async () => {
  dir = await makeTempDir("aive-reader-");
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Loaded {
  file: string;
  info: MediaInfo;
  pts: number[];
  /** Stream time base, seconds per tick. */
  tb: number;
  src: VideoSource;
  /** Identity plan: the whole picture at its display size. */
  plan: LayerPlan;
  w: number;
  h: number;
}

async function load(opts: CodedVideoOptions): Promise<Loaded> {
  const file = await makeCodedVideo(opts);
  const info = await probe(file, { fingerprint: "x" });
  const w = info.width!;
  const h = info.height!;
  const { pts, tb } = await frameTimes(file, info.videoStream!);
  return {
    file,
    info,
    pts,
    tb,
    src: { path: file, stream: info.videoStream!, startTime: info.startTime!, colorMatrix: info.colorMatrix!, ...(info.fps ? { sourceFps: info.fps } : {}) },
    plan: planLayer({ width: w, height: h }, undefined, { width: w, height: h })!,
    w,
    h,
  };
}

async function collect(it: AsyncIterable<Buffer>): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for await (const f of it) out.push(f);
  return out;
}

/**
 * Reads `frames` clip frames sequentially, then a sample of them by random access and a mid-clip
 * sequential start, and checks all against the selection rule computed from ffprobe's timestamps,
 * and random access against sequential byte for byte.
 */
async function checkRule(fx: Loaded, fps: number, origin: number, frames: number, label: string): Promise<number[]> {
  const read = { ...fx.src, origin, fps, plan: fx.plan };
  const seq = await collect(openVideoReader({ ...read, index: 0, frames }));
  assert.equal(seq.length, frames);
  const want = seq.map((_, k) => expectedFrame(fx.pts, fx.info.startTime!, clipSourceTime(origin, k, fps), fx.tb));
  const got = seq.map((b) => frameNumber(b, fx.w, fx.h));
  assert.deepEqual(got, want.map((n) => n % 2500), `${label}: sequential frames follow the rule`);
  const samples = [...new Set([0, 1, 2, Math.floor(frames / 3), Math.floor(frames / 2), frames - 2, frames - 1].filter((k) => k >= 0 && k < frames))];
  await Promise.all(samples.map(async (k) => {
    const still = await readFrameAt({ ...read, index: k });
    assert.ok(still.equals(seq[k]!), `${label}: random access frame ${k} (source frame ${frameNumber(still, fx.w, fx.h)}) is byte-identical to sequential (source frame ${got[k]})`);
  }));
  const k0 = Math.floor(frames / 2);
  const mid = await collect(openVideoReader({ ...read, index: k0, frames: frames - k0 }));
  mid.forEach((b, i) => assert.ok(b.equals(seq[k0 + i]!), `${label}: sequential start at ${k0}, frame ${i}`));
  return want;
}

test("CFR mp4 and mkv at 24/25/30/29.97 fps, read at the same and other project rates", async () => {
  const cases: Array<[CodedVideoOptions, number, number]> = [
    [{ fps: "25", frames: 50, container: "mp4" }, 25, 0.4],
    [{ fps: "25", frames: 50, container: "mp4" }, 30, 0.012],
    [{ fps: "25", frames: 50, container: "mkv" }, 30, 0.012],
    [{ fps: "24", frames: 48, container: "mp4" }, 30, 0.35],
    [{ fps: "24", frames: 48, container: "mkv" }, 25, 0],
    [{ fps: "30", frames: 60, container: "mp4" }, 30, 1],
    [{ fps: "30", frames: 60, container: "mkv" }, 29.97, 0.5],
    [{ fps: "30000/1001", frames: 60, container: "mp4" }, 29.97, 0.5],
    [{ fps: "30000/1001", frames: 60, container: "mkv" }, 30000 / 1001, 0],
    [{ fps: "30000/1001", frames: 60, container: "mp4" }, 15, 0.1],
  ];
  await Promise.all(cases.map(async ([opts, fps, origin]) => {
    const fx = await load(opts);
    const frames = Math.min(40, Math.floor((fx.info.duration - origin) * fps));
    await checkRule(fx, fps, origin, frames, `${opts.fps} fps ${opts.container} -> ${fps} fps from ${origin} s`);
  }));
});

test("25 fps mkv at 30 fps: the frame on screen, with half a millisecond tick of tolerance", async () => {
  const fx = await load({ fps: "25", frames: 50, container: "mkv" });
  assert.equal(fx.tb, 0.001);
  const at = async (origin: number, k: number): Promise<number> =>
    frameNumber(await readFrameAt({ ...fx.src, origin, index: k, fps: 30, plan: fx.plan }), fx.w, fx.h);
  assert.equal(await at(0.012, 2), 1, "0.0787 s: frame 1 (0.040) is on screen, frame 2 starts at 0.080");
  assert.equal(await at(0.0124, 2), 1, "0.0791 s + 0.5 ms is still before 0.080");
  assert.equal(await at(0.0133, 2), 2, "0.0800 s - 0.03 ms: within half a tick of frame 2");
  assert.equal(await at(0.014, 2), 2);
  assert.equal(await at(0, 0), 0);
  assert.equal(await at(0, 1), 0, "0.0333 s is still frame 0");
});

test("tolerance 0.5 ms + 1 µs: 90 kHz NTSC MP4 at its own rate keeps every frame; a coarse 1/25 clock picks nothing early", async () => {
  for (const [rate, fps] of [["24000/1001", 23.976], ["60000/1001", 59.94]] as const) {
    const fx = await load({ fps: rate, frames: 60, container: "mp4", timescale: 90000 });
    assert.equal(fx.tb, 1 / 90000);
    const want = await checkRule(fx, fps, 0, 60, `${rate} at 90 kHz`);
    assert.deepEqual(want, Array.from({ length: 60 }, (_, k) => k), `${rate}: frame k shows source frame k`);
    for (const k of [1, 2, 37]) assert.equal(frameNumber(await readFrameAt({ ...fx.src, origin: 0, index: k, fps, plan: fx.plan }), fx.w, fx.h), k, `${rate} still ${k}`);
  }
  const coarse = await load({ fps: "25", frames: 50, container: "mp4", timescale: 25 });
  assert.equal(coarse.tb, 1 / 25);
  const want = await checkRule(coarse, 30, 0, 30, "1/25 clock at 30 fps");
  assert.deepEqual(want.slice(0, 7), [0, 0, 1, 2, 3, 4, 5], "frames on screen at 0, 33, 67, 100, 133, 167, 200 ms");
});

test("tolerance: fine clocks (120 and 240 fps mp4), 1 ms mkv ticks (29.97 fps keeps every frame)", async () => {
  const f120 = await load({ fps: "120", frames: 24, container: "mp4" });
  assert.ok(f120.tb < 1e-4);
  assert.equal(frameNumber(await readFrameAt({ ...f120.src, origin: 0.007, index: 0, fps: 30, plan: f120.plan }), f120.w, f120.h), 0, "7 ms is before frame 1 at 8.33 ms");
  assert.equal(frameNumber(await readFrameAt({ ...f120.src, origin: 0.0084, index: 0, fps: 30, plan: f120.plan }), f120.w, f120.h), 1);
  await checkRule(f120, 25, 0.007, 4, "120 fps at 25");
  const f240 = await load({ fps: "240", frames: 24, container: "mp4" });
  assert.equal(frameNumber(await readFrameAt({ ...f240.src, origin: 0.003, index: 0, fps: 30, plan: f240.plan }), f240.w, f240.h), 0, "3 ms is before frame 1 at 4.17 ms");
  const ntsc = await load({ fps: "30000/1001", frames: 60, container: "mkv" });
  const want = await checkRule(ntsc, 29.97, 0, 60, "29.97 mkv at 29.97");
  assert.deepEqual(want, Array.from({ length: 60 }, (_, k) => k), "millisecond-rounded timestamps still map frame k to k");
});

test("B-frames (mp4 and mkv) and a long GOP", async () => {
  await Promise.all([
    (async () => checkRule(await load({ fps: "30", frames: 60, container: "mp4", bframes: true }), 30, 0.25, 40, "B-frames mp4"))(),
    (async () => checkRule(await load({ fps: "30", frames: 60, container: "mkv", bframes: true }), 25, 0.3, 40, "B-frames mkv"))(),
    (async () => checkRule(await load({ fps: "25", frames: 250, container: "mp4", gop: 100 }), 25, 0, 250, "long GOP from 0"))(),
    (async () => checkRule(await load({ fps: "25", frames: 250, container: "mp4", gop: 100 }), 30, 7.9, 60, "long GOP late"))(),
  ]);
});

test("the window that drops early frames inside ffmpeg never drops the frame on screen", async () => {
  const fx = await load({ fps: "25", frames: 250, container: "mp4", gop: 100 });
  const args = readerArgs({ ...fx.src, plan: fx.plan }, 7.9, 6.9).join(" ");
  assert.match(args, /-vf select='gte\(t,6\.900000\)',scale=/, "select comes first, before any pixel work");
  // a 0.5 fps source read without knowing its rate: the 1 s default window is too short, the reader retries without it
  const slow = await load({ fps: "1/2", frames: 6, container: "mp4", gop: 2 });
  const { sourceFps: _rate, ...unknownRate } = slow.src;
  for (const origin of [3.5, 5.9, 9]) {
    const f = await readFrameAt({ ...unknownRate, origin, index: 0, fps: 30, plan: slow.plan });
    assert.equal(frameNumber(f, slow.w, slow.h), Math.floor(origin / 2), `0.5 fps at ${origin} s`);
  }
  await checkRule(slow, 30, 2.9, 60, "0.5 fps at 30");
});

test("1 fps and 2 fps sources: the frame already on screen is kept", async () => {
  const one = await load({ fps: "1", frames: 8, container: "mp4", gop: 4 });
  const want = await checkRule(one, 30, 0, 90, "1 fps at 30");
  assert.deepEqual(want.slice(0, 31), [...Array<number>(30).fill(0), 1]);
  await checkRule(one, 30, 2.5, 90, "1 fps at 30 from 2.5 s");
  const two = await load({ fps: "2", frames: 10, container: "mkv", gop: 4 });
  await checkRule(two, 30, 0.4, 60, "2 fps at 30 from 0.4 s");
  assert.equal(frameNumber(await readFrameAt({ ...two.src, origin: 0.4, index: 0, fps: 30, plan: two.plan }), two.w, two.h), 0, "0.4 s shows the 0.0 s frame");
  assert.equal(frameNumber(await readFrameAt({ ...two.src, origin: 2.9, index: 0, fps: 30, plan: two.plan }), two.w, two.h), 5);
});

test("VFR source, video starting 0.5 s after audio, and a file with a second (larger) video stream", async () => {
  const vfr = await load({ fps: "25", frames: 50, container: "mp4", vfr: true });
  assert.equal(vfr.info.vfr, true);
  await checkRule(vfr, 30, 0.1, 50, "VFR mp4");
  const late = await load({ fps: "25", frames: 50, container: "mp4", videoDelay: 0.5 });
  assert.ok(late.info.startTime! >= 0.5, `video start ${late.info.startTime}`);
  await checkRule(late, 25, 0, 40, "delayed video");
  const two = await load({ fps: "25", frames: 30, container: "mp4", secondStream: true });
  assert.equal(two.info.videoStream, 0);
  assert.ok(readerArgs({ ...two.src, plan: two.plan }, undefined).join(" ").includes("-map 0:0"));
  await checkRule(two, 25, 0.2, 20, "first of two video streams");
});

test("23.976 fps: frame 6000 by random access equals the 6000th frame read sequentially", async () => {
  const fx = await load({ fps: "24000/1001", frames: 6010, container: "mp4", gop: 250 });
  const read = { ...fx.src, origin: 0, fps: 23.976, plan: fx.plan };
  const seq = await collect(openVideoReader({ ...read, index: 0, frames: 6001 }));
  const still = await readFrameAt({ ...read, index: 6000 });
  assert.ok(still.equals(seq[6000]!));
  assert.equal(frameNumber(still, fx.w, fx.h), 6000 % 2500);
  assert.equal(expectedFrame(fx.pts, fx.info.startTime!, clipSourceTime(0, 6000, 23.976), fx.tb), 6000);
});

test("MPEG-TS: exact or FRAME_SEEK_FAILED, never a silently wrong frame", async () => {
  const fx = await load({ fps: "25", frames: 100, container: "ts" });
  const read = { ...fx.src, origin: 0, fps: 25, plan: fx.plan };
  const seq = await collect(openVideoReader({ ...read, index: 0, frames: 100 }));
  assert.deepEqual(seq.map((b) => frameNumber(b, fx.w, fx.h)), Array.from({ length: 100 }, (_, n) => n));
  for (const k of [10, 37, 50, 75, 99]) {
    try {
      const still = await readFrameAt({ ...read, index: k });
      assert.ok(still.equals(seq[k]!), `ts frame ${k}`);
    } catch (e) {
      assert.ok(isAiveError(e) && e.code === "FRAME_SEEK_FAILED", String(e));
    }
  }
});

test("past the end: the last frame stays, shortfall counts frames beyond the stream, same buffer", async () => {
  const fx = await load({ fps: "25", frames: 50, container: "mp4" });
  const reader = openVideoReader({ ...fx.src, origin: 1.9, index: 0, frames: 10, fps: 25, plan: fx.plan });
  const frames = await collect(reader);
  assert.deepEqual(frames.map((b) => frameNumber(b, fx.w, fx.h)), [47, 48, 49, 49, 49, 49, 49, 49, 49, 49]);
  assert.equal(reader.shortfall, 7);
  for (let i = 3; i < 10; i++) assert.equal(frames[i], frames[2]);
  const far = await readFrameAt({ ...fx.src, origin: 30, index: 0, fps: 25, plan: fx.plan });
  assert.equal(frameNumber(far, fx.w, fx.h), 49, "far past the end: still the rule (last frame), like the sequential reader");
});

test("a higher output rate yields the same buffer for a repeated source frame", async () => {
  const fx = await load({ fps: "1", frames: 8, container: "mp4", gop: 4 });
  const frames = await collect(openVideoReader({ ...fx.src, origin: 0, index: 0, frames: 5, fps: 30, plan: fx.plan }));
  for (const f of frames) assert.equal(f, frames[0]);
});

test("scaled and cropped output matches ffmpeg's own crop + scale", async () => {
  const fx = await load({ fps: "25", frames: 50, container: "mp4", width: 64, height: 32 });
  const plan = planLayer({ width: 64, height: 32 }, { scale: 2, x: 10 }, { width: 64, height: 32 })!;
  assert.ok(plan.width <= 64 + 4 && plan.src.w < 64, `only the visible part is decoded: ${JSON.stringify(plan)}`);
  const frames = await collect(openVideoReader({ ...fx.src, origin: 1, index: 0, frames: 2, fps: 25, plan }));
  const out = join(dir, "scaled.rgba");
  const { src } = plan;
  await runFfmpeg(["-y", "-ss", "1", "-i", fx.file, "-frames:v", "2", "-vf",
    `crop=${src.w}:${src.h}:${src.x}:${src.y}:exact=1,scale=${plan.width}:${plan.height}:flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix=bt601:in_range=auto:out_range=full`,
    "-f", "rawvideo", "-pix_fmt", "rgba", out]);
  const expected = await readFile(out);
  const size = plan.width * plan.height * 4;
  assert.equal(expected.length, 2 * size);
  frames.forEach((f, i) => assert.ok(f.equals(expected.subarray(i * size, (i + 1) * size)), `frame ${i}`));
});

test("untagged bt709 720p decodes #2060C0 within ±2 per channel", async () => {
  const file = join(dir, "bt709.mp4");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=0x2060C0:s=1280x720:r=25:d=0.2,format=rgb24",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0",
    "-bsf:v", "h264_metadata=matrix_coefficients=2:colour_primaries=2:transfer_characteristics=2", file]);
  const info = await probe(file, { fingerprint: "x" });
  assert.equal(info.colorMatrix, "bt709");
  const plan = planLayer({ width: 1280, height: 720 }, undefined, { width: 64, height: 36 })!;
  const f = await readFrameAt({ path: file, stream: 0, startTime: info.startTime!, colorMatrix: info.colorMatrix!, origin: 0, index: 0, fps: 25, plan });
  const mid = (18 * 64 + 32) * 4;
  const px = [...f.subarray(mid, mid + 4)];
  for (const [c, want] of [[0, 0x20], [1, 0x60], [2, 0xc0]] as const) assert.ok(Math.abs(px[c]! - want) <= 2, `channel ${c}: ${px[c]} vs ${want}`);
  assert.equal(px[3], 255);
});

test("return() before the end kills ffmpeg; abort stops it, also while repeating frames", async () => {
  const fx = await load({ fps: "25", frames: 250, container: "mp4", gop: 100 });
  const read = { ...fx.src, origin: 0, fps: 25, plan: fx.plan };
  const reader = openVideoReader({ ...read, index: 0, frames: 250 });
  assert.equal((await reader.next()).done, false);
  const pid = reader.pid!;
  await reader.return(undefined);
  assert.throws(() => process.kill(pid, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH");
  assert.equal((await reader.next()).done, true);

  const ac = new AbortController();
  const live = openVideoReader({ ...read, index: 0, frames: 250 }, { signal: ac.signal });
  await live.next();
  const livePid = live.pid!;
  ac.abort();
  await assert.rejects(collect(live), (e) => isAiveError(e) && e.code === "FFMPEG_ABORTED");
  assert.throws(() => process.kill(livePid, 0), (e: NodeJS.ErrnoException) => e.code === "ESRCH");
  await assert.rejects(collect(openVideoReader({ ...read, index: 0, frames: 1 }, { signal: ac.signal })), (e) => isAiveError(e) && e.code === "FFMPEG_ABORTED");

  // padding past the end honours the signal too
  const pad = new AbortController();
  const padded = openVideoReader({ ...read, origin: 9.9, index: 0, frames: 100 }, { signal: pad.signal });
  let n = 0;
  await assert.rejects((async () => {
    for await (const _ of padded) if (++n === 20) pad.abort();
  })(), (e) => isAiveError(e) && e.code === "FFMPEG_ABORTED");
  assert.equal(n, 20);
});

test("sources without a usable start time are refused, never guessed", async () => {
  const fx = await load({ fps: "25", frames: 50, container: "mp4" });
  for (const startTime of [Number.NaN, -2, undefined as unknown as number]) {
    await assert.rejects(readFrameAt({ ...fx.src, startTime, origin: 1, index: 0, fps: 25, plan: fx.plan }),
      (e) => isAiveError(e) && e.code === "FRAME_SEEK_FAILED" && /re-import/i.test(e.hint));
  }
});

/** A stub decoder: pixel bytes on a PassThrough, showinfo text pushed by the test. */
function stub(frameSize: number): { out: PassThrough; log: ReturnType<typeof showinfoLog>; record: (n: number, pts: number) => void } {
  const out = new PassThrough();
  const log = showinfoLog(0);
  log.push("[Parsed_showinfo_3 @ 0x1] config in time_base: 1/1000, frame_rate: 25/1\n");
  return { out, log, record: (n, pts) => log.push(`[Parsed_showinfo_3 @ 0x1] n: ${n} pts: ${pts} pts_time:${pts / 1000} duration: 40\n`) };
}

test("frame pairing: records in step pair up; a dropped record, a reset ordinal, partial data and a stall fail loudly", async () => {
  const size = 8;
  { // in step, records and pixels in any chunking
    const s = stub(size);
    s.record(0, 0);
    s.record(1, 40);
    s.out.end(Buffer.alloc(2 * size, 7));
    const got: number[] = [];
    for await (const f of pairFrames(s.out, s.log, size)) got.push(f.p);
    assert.deepEqual(got, [0, 0.04]);
  }
  { // a dropped record: frame 1's record is missing, frame 2's arrives as n: 2
    const s = stub(size);
    s.record(0, 0);
    s.record(2, 80);
    s.out.end(Buffer.alloc(3 * size));
    await assert.rejects((async () => { for await (const _ of pairFrames(s.out, s.log, size)); })(), (e) => isAiveError(e) && e.code === "FFMPEG_FAILED" && /out of step/.test(e.message));
  }
  { // a reset ordinal (filter graph re-initialised)
    const s = stub(size);
    s.record(0, 0);
    s.record(0, 40);
    s.out.end(Buffer.alloc(2 * size));
    await assert.rejects((async () => { for await (const _ of pairFrames(s.out, s.log, size)); })(), (e) => isAiveError(e) && /out of step/.test(e.message));
  }
  { // partial trailing frame
    const s = stub(size);
    s.record(0, 0);
    s.record(1, 40);
    s.out.end(Buffer.alloc(size + 3));
    const got: number[] = [];
    await assert.rejects((async () => { for await (const f of pairFrames(s.out, s.log, size)) got.push(f.p); })(), (e) => isAiveError(e) && e.code === "FFMPEG_FAILED" && /ended inside frame 1/.test(e.message));
    assert.deepEqual(got, [0]);
  }
  { // pixels without a record: stderr ends
    const s = stub(size);
    s.out.end(Buffer.alloc(size));
    s.log.end();
    await assert.rejects((async () => { for await (const _ of pairFrames(s.out, s.log, size)); })(), (e) => isAiveError(e) && /without its timestamp/.test(e.message));
  }
  { // a stall is bounded, and abort ends the wait at once
    const s = stub(size);
    s.out.write(Buffer.alloc(size));
    await assert.rejects((async () => { for await (const _ of pairFrames(s.out, s.log, size, { timeoutMs: 50 })); })(), (e) => isAiveError(e) && /within 50 ms/.test(e.message));
    const t = stub(size);
    t.out.write(Buffer.alloc(size));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const started = Date.now();
    await assert.rejects((async () => { for await (const _ of pairFrames(t.out, t.log, size, { signal: ac.signal })); })(), (e) => isAiveError(e) && e.code === "FFMPEG_ABORTED");
    assert.ok(Date.now() - started < 2000);
  }
});

test("an unreadable file is FFMPEG_FAILED with the stderr tail", async () => {
  const fx = await load({ fps: "25", frames: 50, container: "mp4" });
  await assert.rejects(
    collect(openVideoReader({ ...fx.src, path: join(dir, "missing.mp4"), origin: 0, index: 0, frames: 1, fps: 25, plan: fx.plan })),
    (e) => isAiveError(e) && e.code === "FFMPEG_FAILED" && String(e.details?.["stderrTail"]).length > 0,
  );
});

test("readerArgs: copyts, seek by timestamp from the preceding keyframe, colour matrix for the scaler", () => {
  const plan = planLayer({ width: 16, height: 16 }, undefined, { width: 16, height: 16 })!;
  const args = readerArgs({ path: "x.mp4", stream: 0, startTime: 0, colorMatrix: "bt709", plan }, 1.5).join(" ");
  assert.ok(args.includes("in_color_matrix=bt709:in_range=auto:out_range=full"), args);
  assert.ok(args.includes("-noaccurate_seek -ss 1.500000 -i x.mp4"), args);
  assert.ok(args.includes("-copyts -seek_timestamp 1"), args);
});

test("tolerance is the millisecond precision of project times for every clock: 0.3 ms early still picks the frame, 0.6 ms early does not", async () => {
  assert.equal(selectTolerance(1 / 15360), selectTolerance(0.04));
  assert.equal(selectTolerance(1 / 90000), 0.0005 + 1e-6);
  // A 1/15360 clock at 24 fps: frame 1 starts at 1/24 s = 41.667 ms; an in-point written as 41.4 ms (rounded down) must still show it.
  const fx = await load({ fps: "24", frames: 24, container: "mp4", timescale: 15360 });
  const at = async (origin: number): Promise<number> => frameNumber(await readFrameAt({ ...fx.src, origin, index: 0, fps: 30, plan: fx.plan }), fx.w, fx.h);
  assert.equal(await at(0.0414), 1, "0.27 ms before the frame");
  assert.equal(await at(0.0410), 0, "0.67 ms before the frame: the previous one");
});
