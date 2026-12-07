import { test } from "node:test";
import assert from "node:assert/strict";
import type { Clip, Project, Track } from "../../src/core/types.ts";
import { isAiveError } from "../../src/core/errors.ts";
import {
  activeAt,
  activeAtFrame,
  clipFrames,
  clipRange,
  formatTime,
  frameCount,
  frameTime,
  parseRange,
  parseTime,
  resolveClips,
  snapToFrame,
  sourceTime,
  sourceTimeAtFrame,
  spans,
  timelineDuration,
} from "../../src/core/timeline.ts";

const FPS = 30;

/** Build a small project; media m1 = 10 s with audio, m2 = 20 s silent, m3 = unknown duration. */
function project(tracks: Track[]): Project {
  const fingerprint = "x";
  return {
    aive: "1.0",
    output: { width: 1920, height: 1080, fps: FPS },
    media: {
      m1: { path: "a.mp4", info: { duration: 10, hasVideo: true, hasAudio: true, fingerprint } },
      m2: { path: "b.mp4", info: { duration: 20, hasVideo: true, hasAudio: false, fingerprint } },
      m3: { path: "c.mp4" },
      long: { path: "l.mp4", info: { duration: 40000, hasVideo: true, hasAudio: true, fingerprint } },
    },
    tracks,
  };
}

const clip = (id: string, at: number, extra: Partial<Clip> = {}): Clip => ({ id, media: "m1", at, ...extra });
const video = (id: string, clips: Clip[], extra: Partial<Track> = {}): Track =>
  ({ id, kind: "video", clips, ...extra }) as Track;
const audio = (id: string, clips: Clip[], extra: Partial<Track> = {}): Track =>
  ({ id, kind: "audio", clips, ...extra }) as Track;

const ids = (rcs: { clip: Clip }[]) => rcs.map((r) => r.clip.id);

test("clipRange: in defaults to 0, out to media duration", () => {
  assert.deepEqual(clipRange(clip("c", 5), project([])), { srcIn: 0, srcOut: 10, start: 5, end: 15 });
});

test("clipRange: explicit in/out", () => {
  const p = project([]);
  assert.deepEqual(clipRange(clip("c", 2, { in: 3, out: 7.5 }), p), { srcIn: 3, srcOut: 7.5, start: 2, end: 6.5 });
});

test("clipRange: explicit out works without media info", () => {
  const p = project([]);
  const r = clipRange({ id: "c", media: "m3", at: 0, out: 4 }, p);
  assert.equal(r.end, 4);
});

test("clipRange: missing out and unknown duration throws CLIP_OUT_UNKNOWN", () => {
  const p = project([]);
  for (const media of ["m3", "nope"]) {
    assert.throws(
      () => clipRange({ id: "c", media, at: 0 }, p),
      (e: unknown) => isAiveError(e) && e.code === "CLIP_OUT_UNKNOWN" && e.hint.length > 0,
    );
  }
});

test("resolveClips: ordered by track then start; flags", () => {
  const p = project([
    video("v1", [clip("b", 20), clip("a", 0)], { hidden: true }),
    audio("a1", [clip("c", 1, { muted: true }), clip("d", 0)], { muted: false }),
    { id: "g", kind: "graphics", items: [] },
    video("v2", [{ id: "e", media: "m2", at: 0 }, clip("f", 0, { muted: true })]),
  ]);
  const rcs = resolveClips(p);
  assert.deepEqual(ids(rcs), ["a", "b", "d", "c", "e", "f"]);
  const by = Object.fromEntries(rcs.map((r) => [r.clip.id, r]));
  assert.equal(by.a!.trackIndex, 0);
  assert.equal(by.a!.kind, "video");
  assert.equal(by.a!.trackId, "v1");
  assert.equal(by.a!.mediaId, "m1");
  assert.equal(by.a!.hidden, true);
  assert.equal(by.a!.muted, false);
  assert.equal(by.d!.kind, "audio");
  assert.equal(by.d!.trackIndex, 1);
  assert.equal(by.c!.muted, true);
  assert.equal(by.e!.trackIndex, 3, "graphics tracks keep their index");
  assert.equal(by.e!.muted, true, "media without audio is muted");
  assert.equal(by.f!.muted, true);
  assert.deepEqual([by.a!.start, by.a!.end, by.a!.srcIn, by.a!.srcOut], [0, 10, 0, 10]);
});

test("resolveClips: track.muted mutes its clips", () => {
  const rcs = resolveClips(project([audio("a", [clip("x", 0)], { muted: true })]));
  assert.equal(rcs[0]!.muted, true);
});

test("timelineDuration: max over clips and graphics items; 0 when empty", () => {
  assert.equal(timelineDuration(project([])), 0);
  const p = project([
    video("v", [clip("a", 0, { in: 2, out: 6 })]),
    { id: "g", kind: "graphics", items: [{ id: "t", plugin: "text", at: 3, dur: 9.5 }] },
  ]);
  assert.equal(timelineDuration(p), 12.5);
  const q = project([video("v", [clip("a", 5)]), audio("a", [clip("b", 0)])]);
  assert.equal(timelineDuration(q), 15);
});

test("activeAt: layering order bottom to top", () => {
  const p = project([
    video("v1", [clip("low", 0)]),
    video("v2", [clip("high", 2, { out: 5 })]),
  ]);
  const at3 = activeAt(p, 3);
  assert.deepEqual(ids(at3.video), ["low", "high"]);
  assert.deepEqual(ids(at3.audio), ["low", "high"]);
});

test("activeAt: hidden tracks drop pictures but keep audio; muted drops audio but keeps picture", () => {
  const p = project([
    video("v1", [clip("h", 0)], { hidden: true }),
    video("v2", [clip("m", 0)], { muted: true }),
    audio("a1", [clip("au", 0)]),
    video("v3", [{ id: "silent", media: "m2", at: 0 }]),
  ]);
  const r = activeAt(p, 1);
  assert.deepEqual(ids(r.video), ["m", "silent"]);
  assert.deepEqual(ids(r.audio), ["h", "au"]);
});

test("activeAt: half-open boundaries and gaps", () => {
  const p = project([video("v", [clip("a", 0), clip("b", 12)])]);
  assert.deepEqual(ids(activeAt(p, 0).video), ["a"]);
  assert.deepEqual(ids(activeAt(p, 9.999).video), ["a"]);
  assert.deepEqual(ids(activeAt(p, 10).video), [], "end is exclusive");
  assert.deepEqual(ids(activeAt(p, 11).audio), []);
  assert.deepEqual(ids(activeAt(p, 12).video), ["b"]);
});

test("frame helpers", () => {
  assert.equal(frameCount(10, 30), 300);
  assert.equal(frameCount(1.0166, 30), 31);
  assert.equal(frameTime(45, 30), 1.5);
  assert.equal(snapToFrame(0.0176, 30), 1 / 30);
  assert.equal(snapToFrame(0.0166, 30), 1 / 30, "0.0166 s is 16.6 ms, quantised to 17 ms = 0.51 frames");
  assert.equal(snapToFrame(0.016, 30), 0);
});

test("sourceTime follows timeline time", () => {
  const p = project([video("v", [clip("a", 5, { in: 2, out: 8 })])]);
  const rc = resolveClips(p)[0]!;
  assert.equal(sourceTime(rc, 5), 2);
  assert.equal(sourceTime(rc, 7.5), 4.5);
});

test("clipFrames snaps non-integer edges with Math.round", () => {
  const p = project([video("v", [clip("a", 0.016, { out: 1 })])]);
  const rc = resolveClips(p)[0]!;
  // start 0.016*30 = 0.48 -> 0 ; end 1.016*30 = 30.48 -> 30
  assert.deepEqual(clipFrames(rc, 30), { first: 0, end: 30 });
  const q = project([video("v", [clip("a", 0.02, { out: 1 })])]);
  // 0.6 -> 1 ; 1.02*30 = 30.6 -> 31
  assert.deepEqual(clipFrames(resolveClips(q)[0]!, 30), { first: 1, end: 31 });
});

test("activeAtFrame uses snapped half-open frame ranges", () => {
  const p = project([video("v", [clip("a", 0.02, { out: 1 }), clip("b", 2)])]);
  assert.deepEqual(ids(activeAtFrame(p, 0, 30).video), []);
  assert.deepEqual(ids(activeAtFrame(p, 1, 30).video), ["a"]);
  assert.deepEqual(ids(activeAtFrame(p, 30, 30).video), ["a"]);
  assert.deepEqual(ids(activeAtFrame(p, 31, 30).video), []);
  assert.deepEqual(ids(activeAtFrame(p, 60, 30).video), ["b"]);
  assert.deepEqual(ids(activeAtFrame(p, 60, 30).audio), ["b"]);
});

test("sourceTimeAtFrame is exact after 3 hours", () => {
  const p = project([{ id: "v", kind: "video", clips: [{ id: "c", media: "long", at: 0, in: 10800.1 }] }]);
  const rc = resolveClips(p)[0]!;
  const i = 324000; // 3 h at 30 fps
  const expected = 10800.1 + 10800;
  assert.ok(Math.abs(sourceTimeAtFrame(rc, i, 30) - expected) < 1e-9);
  assert.equal(sourceTimeAtFrame(rc, 0, 30), 10800.1);
  // late clip: first frame of the clip maps to srcIn exactly
  const q = project([video("v", [{ id: "c", media: "long", at: 10800, in: 123.456 }])]);
  const rq = resolveClips(q)[0]!;
  assert.equal(sourceTimeAtFrame(rq, 324000, 30), 123.456);
  assert.ok(Math.abs(sourceTimeAtFrame(rq, 324000 + 3, 30) - 123.556) < 1e-9);
});

test("spans: reordered multi-clip timeline with a 2-layer overlap and a trailing gap", () => {
  // bottom track: a [0,10), b [12,22) (declared out of order); top track: c [5,15); audio tail to 30 s
  const p = project([
    video("v1", [clip("b", 12), clip("a", 0)]),
    video("v2", [clip("c", 5, { out: 10 })]),
    audio("a1", [clip("tail", 0, { out: 30 })]),
  ]);
  const flat = spans(p, 30).map((x) => [x.first, x.end, ids(x.video).join("+")]);
  assert.deepEqual(flat, [
    [0, 150, "a"],
    [150, 300, "a+c"],
    [300, 360, "c"],
    [360, 450, "b+c"],
    [450, 660, "b"],
    [660, 900, ""],
  ]);
});

test("spans: adjacent clips, gaps as empty spans, no merging across differing sets", () => {
  const p = project([video("v", [clip("a", 0, { out: 2 }), clip("b", 2, { out: 2 }), clip("c", 6, { out: 2 })])]);
  const flat = spans(p, 10).map((x) => [x.first, x.end, ids(x.video).join("+")]);
  assert.deepEqual(flat, [
    [0, 20, "a"],
    [20, 40, "b"],
    [40, 60, ""],
    [60, 80, "c"],
  ]);
});

test("spans: range clips the result; default covers the whole timeline", () => {
  const p = project([
    video("v1", [clip("a", 0, { out: 10 })]),
    video("v2", [clip("c", 5, { out: 10 })]),
  ]);
  const flat = (r?: { first: number; end: number }) =>
    spans(p, 10, r).map((x) => [x.first, x.end, ids(x.video).join("+")]);
  assert.deepEqual(flat(), [
    [0, 50, "a"],
    [50, 100, "a+c"],
    [100, 150, "c"],
  ]);
  assert.deepEqual(flat({ first: 30, end: 70 }), [
    [30, 50, "a"],
    [50, 70, "a+c"],
  ]);
  assert.deepEqual(flat({ first: 120, end: 200 }), [
    [120, 150, "c"],
    [150, 200, ""],
  ]);
  assert.deepEqual(flat({ first: 10, end: 10 }), []);
});

test("spans: hidden tracks and audio tracks do not split spans", () => {
  const p = project([
    video("v1", [clip("a", 0, { out: 4 })]),
    video("v2", [clip("hid", 1, { out: 1 })], { hidden: true }),
    audio("a1", [clip("au", 2, { out: 1 })]),
  ]);
  const flat = spans(p, 10).map((x) => [x.first, x.end, ids(x.video).join("+")]);
  assert.deepEqual(flat, [[0, 40, "a"]]);
});

test("spans: video of each span is the same objects as activeAtFrame", () => {
  const p = project([
    video("v1", [clip("a", 0.0166, { out: 3 }), clip("b", 7)]),
    video("v2", [clip("c", 2, { out: 7 })]),
  ]);
  const total = frameCount(timelineDuration(p), 30);
  for (const s of spans(p, 30)) {
    for (const i of [s.first, s.end - 1, Math.floor((s.first + s.end) / 2)]) {
      assert.deepEqual(ids(s.video), ids(activeAtFrame(p, i, 30).video), `frame ${i}`);
    }
  }
  const all = spans(p, 30);
  assert.equal(all[0]!.first, 0);
  assert.equal(all.at(-1)!.end, total);
  for (let k = 1; k < all.length; k++) assert.equal(all[k]!.first, all[k - 1]!.end);
});

test("spans: hundreds of clips over 3 hours is fast", () => {
  const clips: Clip[] = [];
  for (let k = 0; k < 400; k++) clips.push({ id: `c${k}`, media: "long", at: k * 27, in: 0, out: 30 });
  const upper: Clip[] = [];
  for (let k = 0; k < 400; k++) upper.push({ id: `u${k}`, media: "long", at: k * 27 + 10, in: 0, out: 5 });
  const p = project([video("v1", clips), video("v2", upper)]);
  const t0 = performance.now();
  const s = spans(p, 30);
  assert.ok(performance.now() - t0 < 500);
  assert.ok(s.length >= 800);
});

test("formatTime", () => {
  assert.equal(formatTime(62.45), "1:02.450");
  assert.equal(formatTime(3723.45), "1:02:03.450");
  assert.equal(formatTime(0), "0:00.000");
  assert.equal(formatTime(59.9996), "1:00.000");
});

test("parseTime: accepted forms", () => {
  assert.equal(parseTime("1:02:03.45"), 3723.45);
  assert.equal(parseTime("02:03.5"), 123.5);
  assert.equal(parseTime("123.4"), 123.4);
  assert.equal(parseTime("123.4s"), 123.4);
  assert.equal(parseTime("  7 "), 7);
  assert.equal(parseTime(".5"), 0.5);
  assert.equal(parseTime("5."), 5);
  assert.equal(parseTime("1:.5"), 60.5);
  assert.throws(() => parseTime("."), (e: unknown) => isAiveError(e) && e.code === "TIME_INVALID");
  assert.equal(parseTime("0:00.000"), 0);
});

test("formatTime / parseTime round-trip", () => {
  for (const t of [0, 0.001, 62.45, 3723.45, 59.999, 36000.5, 12345.678]) {
    assert.equal(parseTime(formatTime(t)), t);
  }
});

test("parseTime: bad input throws TIME_INVALID with hint", () => {
  for (const bad of ["", "abc", "1:2:3:4", "1:75", "-5", "1:", ":30", "1..2", "12x"]) {
    assert.throws(
      () => parseTime(bad),
      (e: unknown) => isAiveError(e) && e.code === "TIME_INVALID" && e.hint.length > 0,
      bad,
    );
  }
});

test("parseRange", () => {
  assert.deepEqual(parseRange("1:02-1:30.5"), [62, 90.5]);
  assert.deepEqual(parseRange("0-10s"), [0, 10]);
  assert.deepEqual(parseRange(" 5 - 6 "), [5, 6]);
  for (const bad of ["5", "5-5", "10-5", "1-2-3", "-5", "a-b"]) {
    assert.throws(
      () => parseRange(bad),
      (e: unknown) => isAiveError(e) && (e.code === "RANGE_INVALID" || e.code === "TIME_INVALID") && e.hint.length > 0,
      bad,
    );
  }
  assert.throws(() => parseRange("10-5"), (e: unknown) => isAiveError(e) && e.code === "RANGE_INVALID");
  assert.throws(() => parseRange("5"), (e: unknown) => isAiveError(e) && e.code === "RANGE_INVALID");
});

test("abutting clips never get a gap or overlap from float error", () => {
  // 0.35 + (0.2 - 0.1) = 0.44999999999999996 in floats; B starts at 0.45 (13.5 frames at 30 fps)
  const a30: Clip = { id: "a", media: "m1", at: 0.35, in: 0.1, out: 0.2 };
  const b30: Clip = { id: "b", media: "m1", at: 0.45, out: 1 };
  const a25: Clip = { id: "a", media: "m1", at: 0.28, in: 0, out: 0.3 };
  const b25: Clip = { id: "b", media: "m1", at: 0.58, out: 1 };
  for (const [a, b, fps] of [[a30, b30, 30], [a25, b25, 25]] as const) {
    const p = project([video("v", [a, b])]);
    const [ra, rb] = resolveClips(p);
    assert.equal(clipFrames(ra!, fps).end, clipFrames(rb!, fps).first);
    const s = spans(p, fps);
    assert.deepEqual(s.map((x) => ids(x.video).join("+")), ["", "a", "b"], "only the leading gap, none between a and b");
  }
});

test("fuzz: abutting pairs on the ms grid have no frame mismatch at any fps", () => {
  const fpsList = [24, 25, 30, 50, 60, 30000 / 1001, 24000 / 1001];
  let mismatches = 0;
  let n = 0;
  for (const fps of fpsList) {
    for (let atMs = 0; atMs < 3000; atMs += 7) {
      for (const [inMs, durMs] of [[100, 100], [0, 300], [250, 17], [3, 1001]] as const) {
        const a: Clip = { id: "a", media: "long", at: atMs / 1000, in: inMs / 1000, out: (inMs + durMs) / 1000 };
        const b: Clip = { id: "b", media: "long", at: (atMs + durMs) / 1000, in: 0, out: 1 };
        const [ra, rb] = resolveClips(project([video("v", [a, b])]));
        n++;
        if (clipFrames(ra!, fps).end !== clipFrames(rb!, fps).first) mismatches++;
      }
    }
  }
  assert.ok(n > 1000);
  assert.equal(mismatches, 0);
});

test("non-integer fps: frameCount and snapToFrame stay sensible", () => {
  const fps = 30000 / 1001;
  assert.equal(frameCount(10.01, fps), 300);
  assert.equal(frameCount(1, fps), 30);
  assert.ok(Math.abs(snapToFrame(1.0, fps) - 30 / fps) < 1e-12);
  assert.equal(frameCount(1, 24000 / 1001), 24);
});

test("overlapping clips on one track: declaration/start order is the layering order", () => {
  const p = project([video("v", [clip("late", 5), clip("early", 0)])]);
  assert.deepEqual(ids(resolveClips(p)), ["early", "late"]);
  assert.deepEqual(ids(activeAt(p, 7).video), ["early", "late"]);
  const flat = spans(p, 10).map((x) => [x.first, x.end, ids(x.video).join("+")]);
  assert.deepEqual(flat, [
    [0, 50, "early"],
    [50, 100, "early+late"],
    [100, 150, "late"],
  ]);
});

test("3 hours at 29.97 fps: contiguous clips and exact source times", () => {
  const fps = 30000 / 1001;
  const a: Clip = { id: "a", media: "long", at: 10790.123, in: 5, out: 14.777 }; // ends 10799.9
  const b: Clip = { id: "b", media: "long", at: 10799.9, in: 12345.678, out: 12355.678 };
  const p = project([video("v", [a, b])]);
  const [ra, rb] = resolveClips(p);
  assert.equal(clipFrames(ra!, fps).end, clipFrames(rb!, fps).first);
  const first = clipFrames(rb!, fps).first;
  assert.equal(sourceTimeAtFrame(rb!, first, fps), 12345.678);
  for (const k of [1, 1000, 299]) {
    assert.ok(Math.abs(sourceTimeAtFrame(rb!, first + k, fps) - (12345.678 + (k * 1001) / 30000)) < 1e-9);
  }
  assert.deepEqual(spans(p, fps).map((s) => ids(s.video).join("+")), ["", "a", "b"]);
});

test("media without a video stream shows no picture but keeps its audio", () => {
  const p = project([video("v", [{ id: "snd", media: "mus", at: 0 }])]);
  p.media.mus = { path: "m.mp3", info: { duration: 5, hasVideo: false, hasAudio: true, fingerprint: "x" } };
  const r = activeAt(p, 1);
  assert.deepEqual(ids(r.video), []);
  assert.deepEqual(ids(r.audio), ["snd"]);
  assert.deepEqual(spans(p, 10).map((x) => x.video.length), [0]);
});

test("spans: invalid frame range throws RANGE_INVALID", () => {
  const p = project([video("v", [clip("a", 0)])]);
  for (const range of [{ first: 0.5, end: 10 }, { first: -1, end: 10 }, { first: 0, end: NaN }, { first: 0, end: 1.5 }]) {
    assert.throws(() => spans(p, 30, range), (e: unknown) => isAiveError(e) && e.code === "RANGE_INVALID" && e.hint.length > 0);
  }
});

test("frameAt maps a time to the frame on screen (floor, exact starts stay put)", async () => {
  const { frameAt } = await import("../../src/core/timeline.ts");
  assert.equal(frameAt(0, 30), 0);
  assert.equal(frameAt(0.02, 30), 0);
  assert.equal(frameAt(1 / 30, 30), 1);
  assert.equal(frameAt(0.53, 24), 12);
  for (const fps of [24, 25, 30, 60, 30000 / 1001]) {
    for (let n = 0; n < 20000; n += 7) assert.equal(frameAt(n / fps, fps), n);
  }
});

test("canonicalFps: NTSC rates become n*1000/1001, integers n/1, others /1000", async () => {
  const { canonicalFps, fpsRational } = await import("../../src/core/timeline.ts");
  for (const [fps, num] of [[23.976, 24000], [29.97, 30000], [47.952, 48000], [59.94, 60000], [119.88, 120000], [29.9685, 30000], [29.972, 30000]] as const) {
    assert.deepEqual(canonicalFps(fps), { num, den: 1001, value: num / 1001 }, `${fps}`);
    assert.deepEqual(canonicalFps(num / 1001), canonicalFps(fps), `exact ${num}/1001`);
  }
  assert.deepEqual(canonicalFps(30), { num: 30, den: 1, value: 30 });
  assert.deepEqual(canonicalFps(1), { num: 1, den: 1, value: 1 });
  assert.deepEqual(canonicalFps(12.5), { num: 25, den: 2, value: 12.5 });
  assert.deepEqual(canonicalFps(29.9), { num: 299, den: 10, value: 29.9 });
  assert.equal(canonicalFps(29.965).den, 200); // outside the ±0.002 NTSC window
  assert.equal(fpsRational(29.97), "30000/1001");
  assert.equal(fpsRational(25), "25/1");
  for (const bad of [0, -1, Number.NaN, Infinity]) assert.throws(() => canonicalFps(bad), (e: unknown) => isAiveError(e) && e.code === "FPS_INVALID");
});

test("23.976 and 24000/1001 are the same rate: frame 6000 maps identically everywhere", async () => {
  const { frameAt, clipSourceTime } = await import("../../src/core/timeline.ts");
  const a = 23.976;
  const b = 24000 / 1001;
  assert.equal(frameTime(6000, a), frameTime(6000, b));
  assert.ok(Math.abs(frameTime(6000, a) - 250.25) < 1e-9);
  assert.equal(frameAt(frameTime(6000, a), a), 6000);
  assert.equal(frameAt(frameTime(6000, a), b), 6000);
  assert.equal(frameCount(250.25, a), frameCount(250.25, b));
  // without canonicalisation 6000 / 23.976 = 250.2502 s but 6000 frames of 24000/1001 end at 250.25 s
  const p = project([video("v", [clip("a", 1.5, { in: 3, out: 300 })])]);
  const rc = resolveClips(p)[0]!;
  // still (random access) and sequence (origin + k) agree bit for bit
  const first = clipFrames(rc, a).first;
  assert.equal(sourceTimeAtFrame(rc, 6000, a), clipSourceTime(rc.srcIn, 6000 - first, a));
  assert.equal(sourceTimeAtFrame(rc, 6000, a), sourceTimeAtFrame(rc, 6000, b));
  assert.deepEqual(clipFrames(rc, a), clipFrames(rc, b));
  assert.deepEqual(spans(p, a), spans(p, b));
});
