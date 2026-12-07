import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { projectPaths } from "../../src/core/paths.ts";
import type { Project } from "../../src/core/types.ts";
import { cursorAt, formatCursor, readCursor, writeCursor } from "../../src/preview/cursor.ts";
import { makeTempDir } from "../helpers/media.ts";

const info = (duration: number, hasVideo = true) => ({ duration, hasVideo, hasAudio: true, fingerprint: "x" });

/** v1: c1 [0,10) m1; v2 (top): c2 [4,8) m2 (src 20..24); a1: a1c [0,20) audio-only music m3. */
const project: Project = {
  aive: "1.0",
  output: { width: 320, height: 240, fps: 30 },
  media: { m1: { path: "a.mp4", info: info(60) }, m2: { path: "b.mp4", info: info(60) }, m3: { path: "m.mp3", info: info(60, false) } },
  tracks: [
    { id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 5, out: 15, at: 0 }] },
    { id: "v2", kind: "video", clips: [{ id: "c2", media: "m2", in: 20, out: 24, at: 4 }] },
    { id: "a1", kind: "audio", clips: [{ id: "a1c", media: "m3", in: 0, out: 20, at: 0 }] },
  ],
};

let dir: string;
before(async () => {
  dir = await makeTempDir("aive-cursor-");
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("cursorAt picks the topmost visible video clip", () => {
  const c = cursorAt(project, 5);
  assert.equal(c.t, 5);
  assert.equal(c.timecode, "0:05.000");
  assert.equal(c.frame, 150);
  assert.deepEqual(c.clip, { id: "c2", track: "v2", media: "m2", srcTime: 21, srcTimecode: "0:21.000" });
  assert.equal(cursorAt(project, 1).clip?.id, "c1");
  assert.equal(cursorAt(project, 1).clip?.srcTime, 6);
});

test("cursorAt clip edges are half-open: the end belongs to the next clip", () => {
  assert.equal(cursorAt(project, 8).clip?.id, "c1");
  assert.equal(cursorAt(project, 4).clip?.id, "c2");
});

test("cursorAt falls back to the topmost audible clip, then to null", () => {
  assert.equal(cursorAt(project, 12).clip?.id, "a1c"); // video ended at 10, audio-only continues
  assert.equal(cursorAt(project, 12).clip?.track, "a1");
  assert.equal(cursorAt(project, 25).clip, null);
});

test("cursorAt rounds the time to milliseconds and computes the frame", () => {
  const c = cursorAt(project, 12.4);
  assert.equal(c.timecode, "0:12.400");
  assert.equal(c.frame, 372);
  assert.match(c.at, /^\d{4}-\d\d-\d\dT/);
});

test("cursorAt works on frames: a sub-frame time maps to its frame's source time", () => {
  const c = cursorAt(project, 5.01); // still frame 150
  assert.equal(c.frame, 150);
  assert.equal(c.clip?.srcTime, 21);
  assert.equal(cursorAt(project, 5.034).frame, 151);
  assert.equal(cursorAt(project, 5.034).clip?.srcTimecode, "0:21.033");
});

test("cursorAt uses the renderer's frame rule for clip edges that are not frame aligned", () => {
  // Clip starts at 0.35 s = frame 10.5, which the renderer snaps to frame 11 (Math.round).
  const p: Project = { ...project, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 0, out: 2, at: 0.35 }] }] };
  assert.equal(cursorAt(p, 0.35).frame, 10);
  assert.equal(cursorAt(p, 0.35).clip, null, "frame 10 is before the clip's first frame");
  assert.equal(cursorAt(p, 0.37).frame, 11);
  assert.equal(cursorAt(p, 0.37).clip?.srcTime, 0);
});

test("formatCursor: one line, with and without a clip", () => {
  assert.equal(formatCursor({ ...cursorAt(project, 5), at: "x" }), "0:05.000 (frame 150) → clip c2 on v2, m2 at 0:21.000");
  assert.equal(formatCursor({ ...cursorAt(project, 25), at: "x" }), "0:25.000 (frame 750) → no clip (gap)");
});

test("writeCursor / readCursor round trip; readCursor is null when missing or broken", async () => {
  assert.equal(await readCursor(dir), null);
  const written = await writeCursor(dir, project, 5);
  assert.equal(written.clip?.id, "c2");
  assert.deepEqual(await readCursor(dir), written);
  const raw = JSON.parse(await readFile(projectPaths(dir).cursor, "utf8"));
  assert.equal(raw.t, 5);
  await rm(projectPaths(dir).cursor);
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(projectPaths(dir).dot, { recursive: true });
  await writeFile(projectPaths(dir).cursor, "{not json");
  assert.equal(await readCursor(dir), null);
  await writeFile(join(projectPaths(dir).dot, "cursor.json"), JSON.stringify({ t: "x" }));
  assert.equal(await readCursor(dir), null);
});
