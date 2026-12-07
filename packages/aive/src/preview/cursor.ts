/**
 * The timeline cursor (SPEC.md §3.4): the moment the user clicked in the preview, stored in
 * `.aive/cursor.json` so Claude can read exactly what "here" means (`aive cursor`).
 */
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../core/fsutil.ts";
import { projectPaths } from "../core/paths.ts";
import { activeAtFrame, formatTime, frameAt, sourceTimeAtFrame } from "../core/timeline.ts";
import type { Project, Seconds } from "../core/types.ts";

/** A recorded timeline position and what plays there. */
export interface Cursor {
  /** Timeline time in seconds (millisecond precision). */
  t: Seconds;
  /** `t` as `m:ss.mmm`. */
  timecode: string;
  /** Output frame number at `t`. */
  frame: number;
  /** The clip at `t`: topmost visible video clip, else topmost audible clip, else null (gap). */
  clip: { id: string; track: string; media: string; srcTime: Seconds; srcTimecode: string } | null;
  /** ISO time the cursor was recorded. */
  at: string;
}

/**
 * Describes timeline time `t`: its timecode, its output frame (`frameAt`, the rule shared with
 * `aive frames`) and the clip on screen (or audible) in that frame, with the source time of that frame.
 */
export function cursorAt(project: Project, t: Seconds): Cursor {
  const time = Math.round(t * 1000) / 1000;
  const fps = project.output.fps;
  const frame = frameAt(time, fps);
  const active = activeAtFrame(project, frame, fps);
  const rc = active.video.at(-1) ?? active.audio.at(-1);
  const src = rc === undefined ? undefined : sourceTimeAtFrame(rc, frame, fps);
  return {
    t: time,
    timecode: formatTime(time),
    frame,
    clip:
      rc === undefined || src === undefined
        ? null
        : { id: rc.clip.id, track: rc.trackId, media: rc.mediaId, srcTime: Math.round(src * 1000) / 1000, srcTimecode: formatTime(src) },
    at: new Date().toISOString(),
  };
}

/** Computes the cursor at `t` and writes it atomically to `.aive/cursor.json`. */
export async function writeCursor(projectDir: string, project: Project, t: Seconds): Promise<Cursor> {
  const cursor = cursorAt(project, t);
  await writeFileAtomic(projectPaths(projectDir).cursor, `${JSON.stringify(cursor, null, 2)}\n`);
  return cursor;
}

/** Reads `.aive/cursor.json`; null when it is missing or not a cursor. */
export async function readCursor(projectDir: string): Promise<Cursor | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(projectPaths(projectDir).cursor, "utf8"));
  } catch {
    return null;
  }
  const o = data as Partial<Cursor> | null;
  const ok = typeof o === "object" && o !== null && typeof o.t === "number" && typeof o.timecode === "string" && typeof o.frame === "number";
  return ok ? (data as Cursor) : null;
}

/** One line for people and logs: `0:12.400 (frame 372) → clip c2 on v1, m1 at 0:42.100`. */
export function formatCursor(c: Cursor): string {
  const where = c.clip === null ? "no clip (gap)" : `clip ${c.clip.id} on ${c.clip.track}, ${c.clip.media} at ${c.clip.srcTimecode}`;
  return `${c.timecode} (frame ${c.frame}) → ${where}`;
}
