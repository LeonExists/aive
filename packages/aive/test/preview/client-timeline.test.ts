import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTime, frameAt } from "../../src/core/timeline.ts";
import { cursorAt, formatCursor as serverFormatCursor } from "../../src/preview/cursor.ts";
import type { Project } from "../../src/core/types.ts";

/** Clip as sent by `/api/state`. */
interface ClipInfo {
  id: string;
  track: string;
  trackIndex: number;
  kind: "video" | "audio";
  media: string;
  start: number;
  end: number;
  srcIn: number;
  srcOut: number;
  hidden: boolean;
  muted: boolean;
}
interface TimelineModule {
  frameAt(t: number, fps: number): number;
  formatTime(t: number): string;
  formatCursor(c: ReturnType<typeof cursorAt>): string;
  clipAt(clips: ClipInfo[], t: number): ClipInfo | null;
  nextBoundary(clips: ClipInfo[], t: number): number | null;
  nextClip(clips: ClipInfo[], t: number): ClipInfo | null;
  srcTimeOf(clip: ClipInfo, t: number): number;
  clampTime(t: number, d: number): number;
  clipBox(c: ClipInfo, d: number): { left: number; width: number };
  xToTime(x: number, w: number, d: number): number;
  timeToPercent(t: number, d: number): number;
  trackRows(clips: ClipInfo[]): { id: string; trackIndex: number; clips: ClipInfo[] }[];
  rulerTicks(d: number, w: number, min?: number): { t: number; percent: number; label: string }[];
  mediaColor(media: string): string;
}

// Plain JS next to the server; imported dynamically so the typechecker does not need allowJs.
const tl = (await import(new URL("../../src/preview/client/timeline.js", import.meta.url).href)) as TimelineModule;

const clip = (id: string, track: string, trackIndex: number, start: number, end: number, extra: Partial<ClipInfo> = {}): ClipInfo => ({
  id, track, trackIndex, kind: "video", media: "m1", start, end, srcIn: 10, srcOut: 10 + (end - start), hidden: false, muted: false, ...extra,
});

// v1: c1 [0,4) c3 [6,10)   v2 (top): c2 [3,5)   a1 (audio): a1c [0,10)
const clips: ClipInfo[] = [
  clip("c1", "v1", 0, 0, 4),
  clip("c3", "v1", 0, 6, 10, { media: "m2" }),
  clip("c2", "v2", 1, 3, 5, { media: "m3" }),
  clip("a1c", "a1", 2, 0, 10, { kind: "audio" }),
];

test("formatTime matches the core formatTime", () => {
  for (const t of [0, 0.5, 12.4, 59.9996, 61, 3599.999, 3600, 7325.25, -1.5]) assert.equal(tl.formatTime(t), formatTime(t));
});

test("frameAt matches the core frameAt (the rule shared with aive frames)", () => {
  for (const fps of [24, 25, 29.97, 30, 60]) {
    for (let i = 0; i < 2000; i++) {
      const t = i / 997 + (i % 7) / (fps * 2); // mix of exact frame starts, float-noisy and sub-frame times
      assert.equal(tl.frameAt(t, fps), frameAt(t, fps), `t=${t} fps=${fps}`);
    }
    for (const k of [0, 1, 10, 299, 1800]) assert.equal(tl.frameAt(k / fps, fps), k);
  }
  assert.equal(tl.frameAt(-1, 30), 0);
});

test("formatCursor matches the server's formatCursor", () => {
  const project: Project = {
    aive: "1.0",
    output: { width: 320, height: 240, fps: 30 },
    media: { m1: { path: "a.mp4", info: { duration: 20, hasVideo: true, hasAudio: true, fingerprint: "x" } } },
    tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", at: 0 }] }],
  };
  for (const t of [0, 12.4, 25]) {
    const c = cursorAt(project, t);
    assert.equal(tl.formatCursor(c), serverFormatCursor(c));
  }
});

test("clipAt: topmost visible clip wins, gaps and audio-only give null, end is exclusive", () => {
  assert.equal(tl.clipAt(clips, 1)?.id, "c1");
  assert.equal(tl.clipAt(clips, 3.5)?.id, "c2");
  assert.equal(tl.clipAt(clips, 5), null); // c2 ended at 5 (exclusive), c3 starts at 6
  assert.equal(tl.clipAt(clips, 5.5), null);
  assert.equal(tl.clipAt(clips, 4)?.id, "c2"); // c1 ended at 4, c2 still on top
  assert.equal(tl.clipAt(clips, 6)?.id, "c3");
  assert.equal(tl.clipAt(clips, 10), null);
  assert.equal(tl.clipAt([clip("h", "v1", 0, 0, 5, { hidden: true })], 1), null);
});

test("nextBoundary / nextClip find the next change of picture", () => {
  assert.equal(tl.nextBoundary(clips, 0), 3);
  assert.equal(tl.nextBoundary(clips, 3), 4);
  assert.equal(tl.nextBoundary(clips, 4), 5);
  assert.equal(tl.nextBoundary(clips, 10), null);
  assert.equal(tl.nextClip(clips, 0)?.id, "c2"); // overlay starts at 3
  assert.equal(tl.nextClip(clips, 3)?.id, "c2"); // boundary at 4 (c1 ends) still shows c2
  assert.equal(tl.nextClip(clips, 4.5)?.id, "c3"); // 5 is a gap, skip to 6
  assert.equal(tl.nextClip(clips, 6), null);
});

test("srcTimeOf maps timeline to source time and clamps", () => {
  const c = clip("c", "v1", 0, 5, 9, { srcIn: 20, srcOut: 24 });
  assert.equal(tl.srcTimeOf(c, 5), 20);
  assert.equal(tl.srcTimeOf(c, 7.5), 22.5);
  assert.equal(tl.srcTimeOf(c, 9), 24);
  assert.equal(tl.srcTimeOf(c, 100), 24);
  assert.equal(tl.srcTimeOf(c, 0), 20);
});

test("layout maths: clampTime, clipBox, xToTime, timeToPercent", () => {
  assert.equal(tl.clampTime(-1, 10), 0);
  assert.equal(tl.clampTime(11, 10), 10);
  assert.deepEqual(tl.clipBox(clip("c", "v1", 0, 2, 5), 10), { left: 20, width: 30 });
  assert.deepEqual(tl.clipBox(clip("c", "v1", 0, 2, 5), 0), { left: 0, width: 0 });
  assert.equal(tl.xToTime(250, 500, 10), 5);
  assert.equal(tl.xToTime(-5, 500, 10), 0);
  assert.equal(tl.xToTime(900, 500, 10), 10);
  assert.equal(tl.xToTime(10, 0, 10), 0);
  assert.equal(tl.timeToPercent(2.5, 10), 25);
  assert.equal(tl.timeToPercent(5, 0), 0);
});

test("trackRows: topmost track first, clips grouped", () => {
  const rows = tl.trackRows(clips);
  assert.deepEqual(rows.map((r) => r.id), ["a1", "v2", "v1"]);
  assert.deepEqual(rows[2]?.clips.map((c) => c.id), ["c1", "c3"]);
});

test("rulerTicks: nice steps, at least minPx apart, labels via formatTime", () => {
  const ticks = tl.rulerTicks(60, 800);
  assert.deepEqual(ticks.slice(0, 3).map((t) => t.t), [0, 10, 20]); // 800/60 = 13.3 px/s: 5 s = 67 px is too tight, 10 s = 133 px
  assert.equal(ticks.at(-1)?.t, 60);
  assert.equal(ticks[1]?.label, "0:10.000");
  assert.equal(ticks[1]?.percent, (10 / 60) * 100);
  assert.deepEqual(tl.rulerTicks(0, 800), []);
  assert.deepEqual(tl.rulerTicks(10, 0), []);
});

test("mediaColor is stable and differs between ids", () => {
  assert.equal(tl.mediaColor("m1"), tl.mediaColor("m1"));
  assert.notEqual(tl.mediaColor("m1"), tl.mediaColor("m2"));
  assert.match(tl.mediaColor("m1"), /^hsl\(\d+ \d+% \d+%\)$/);
});
