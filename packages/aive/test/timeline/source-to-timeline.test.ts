import { test } from "node:test";
import assert from "node:assert/strict";
import type { Project, VideoTrack } from "../../src/core/types.ts";
import { clipFrames, resolveClips, snapToFrame, sourceToTimeline } from "../../src/core/timeline.ts";

const info = (duration: number) => ({ duration, hasVideo: true, hasAudio: true, fingerprint: "x" });

/** m1 (100 s): c1 src 0-10 at 0, c2 src 20-35 at 10, c3 src 50-55 at 25 (v1); c4 src 0-10 at 0 (a1). m2: c5 src 0-5 at 30. */
function project(fps = 30): Project {
  return {
    aive: "1.0",
    output: { width: 1920, height: 1080, fps },
    media: { m1: { path: "a.mp4", info: info(100) }, m2: { path: "b.mp4", info: info(50) } },
    tracks: [
      { id: "v1", kind: "video", clips: [
        { id: "c1", media: "m1", in: 0, out: 10, at: 0 },
        { id: "c2", media: "m1", in: 20, out: 35, at: 10 },
        { id: "c3", media: "m1", in: 50, out: 55, at: 25 },
        { id: "c5", media: "m2", in: 0, out: 5, at: 30 },
      ] },
      { id: "a1", kind: "audio", clips: [{ id: "c4", media: "m1", in: 0, out: 10, at: 0 }] },
    ],
  };
}

test("a source range inside one clip maps to the timeline position of that clip", () => {
  assert.deepEqual(sourceToTimeline(project(), "m1", 22, 25), [{ track: "v1", clip: "c2", from: 12, to: 15 }]);
});

test("a range across several clips gives one entry per clip, clipped to each clip's in/out, in track order", () => {
  assert.deepEqual(sourceToTimeline(project(), "m1", 5, 52), [
    { track: "v1", clip: "c1", from: 5, to: 10 },
    { track: "v1", clip: "c2", from: 10, to: 25 },
    { track: "v1", clip: "c3", from: 25, to: 27 },
    { track: "a1", clip: "c4", from: 5, to: 10 },
  ]);
});

test("source material that is not on the timeline, other media and empty ranges give nothing", () => {
  assert.deepEqual(sourceToTimeline(project(), "m1", 10, 20), []);
  assert.deepEqual(sourceToTimeline(project(), "m1", 60, 90), []);
  assert.deepEqual(sourceToTimeline(project(), "m9", 0, 10), []);
  assert.deepEqual(sourceToTimeline(project(), "m1", 22, 22), []);
  assert.deepEqual(sourceToTimeline(project(), "m1", 30, 22), []);
});

test("a range covering a whole clip maps exactly onto the clip's frame edges, at any frame rate", () => {
  for (const fps of [24, 25, 29.97, 30, 60]) {
    const p = project(fps);
    (p.tracks[0] as VideoTrack).clips[1]!.at = 10.0333;
    const rc = resolveClips(p).find((c) => c.clip.id === "c2")!;
    const [hit] = sourceToTimeline(p, "m1", 0, 100).filter((h) => h.clip === "c2");
    const f = clipFrames(rc, fps);
    assert.equal(hit!.from, snapToFrame(rc.start, fps), `from at ${fps}`);
    assert.equal(hit!.to, snapToFrame(rc.end, fps), `to at ${fps}`);
    assert.ok(f.end > f.first);
  }
});

test("results are snapped to whole output frames, and ranges shorter than half a frame vanish", () => {
  const p = project(30);
  const [a] = sourceToTimeline(p, "m1", 20.01, 20.5);
  assert.equal(Math.abs(a!.from * 30 - Math.round(a!.from * 30)) < 1e-9, true);
  assert.deepEqual(sourceToTimeline(p, "m1", 20.001, 20.002), []);
});
