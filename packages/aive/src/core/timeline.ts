/**
 * Timeline model: pure functions over the project data (no I/O, no rendering).
 *
 * Two views of the same edit:
 *  - time based (`activeAt`, `sourceTime`): seconds, clip covers [start, end);
 *  - frame based (`activeAtFrame`, `spans`, `sourceTimeAtFrame`): what the renderer
 *    and `aive frames` use. Output frame i shows timeline time i/fps and clip edges
 *    snap with `Math.round(t * fps)` (after quantising to whole milliseconds, so float noise like
 *    0.35 + 0.1 never moves an edge by a frame), so a clip covers frames [toFrame(start), toFrame(end)).
 *
 * All frame maths use `canonicalFps(fps).value`, so 29.97 and 30000/1001 are the same rate.
 *
 * Graphics tracks are not part of `spans` / `activeAt`: the graphics plugin handles them later
 * (they only count toward `timelineDuration`).
 */
import { AiveError } from "./errors.ts";
import type { Clip, Project, Seconds } from "./types.ts";

/** A clip of a video/audio track with its defaults filled in and its track flags folded in. */
export interface ResolvedClip {
  trackId: string;
  /** Index of the track in `project.tracks` (also its layer: higher = on top). */
  trackIndex: number;
  /** Kind of the track the clip sits on. Audio-track clips never show a picture. */
  kind: "video" | "audio";
  clip: Clip;
  mediaId: string;
  /** Timeline range [start, end). */
  start: Seconds;
  end: Seconds;
  /** Source range [srcIn, srcOut). */
  srcIn: Seconds;
  srcOut: Seconds;
  /** No picture: the track is hidden, or the media has no video stream. */
  hidden: boolean;
  /** No audio: track or clip muted, or the media has no audio stream. */
  muted: boolean;
}

/** A run of output frames [first, end) in which the same set of pictures is visible. */
export interface Span {
  first: number;
  end: number;
  /** Visible video clips, bottom layer first. Empty for gaps. */
  video: ResolvedClip[];
}

/** Clips active at one moment: pictures bottom→top, and audible clips. */
export interface Active {
  video: ResolvedClip[];
  audio: ResolvedClip[];
}

// ---------------------------------------------------------------------------
// Clips

/** Source and timeline range of a clip, with `in`/`out` defaults applied. Throws CLIP_OUT_UNKNOWN when `out` cannot be determined. */
export function clipRange(
  clip: Clip,
  project: Project,
): { srcIn: Seconds; srcOut: Seconds; start: Seconds; end: Seconds } {
  const srcIn = clip.in ?? 0;
  const srcOut = clip.out ?? project.media[clip.media]?.info?.duration;
  if (srcOut === undefined) {
    throw new AiveError(
      "CLIP_OUT_UNKNOWN",
      `Clip "${clip.id}" has no "out" and the duration of media "${clip.media}" is unknown.`,
      `Set "out" on the clip, or (re-)import the media so its duration is probed.`,
      { clip: clip.id, media: clip.media },
    );
  }
  const end = Math.round((clip.at + (srcOut - srcIn)) * 1000) / 1000; // ms grid: no float noise
  return { srcIn, srcOut, start: clip.at, end };
}

/**
 * All clips of video and audio tracks, ordered by track index, then start time (ties keep
 * declaration order). Clips may overlap on one track: this order is the layering order,
 * so of two overlapping clips the later-starting one is drawn on top.
 */
export function resolveClips(project: Project): ResolvedClip[] {
  const out: ResolvedClip[] = [];
  project.tracks.forEach((track, trackIndex) => {
    if (track.kind === "graphics") return;
    const resolved = track.clips.map((clip): ResolvedClip => {
      const range = clipRange(clip, project);
      const info = project.media[clip.media]?.info;
      return {
        trackId: track.id,
        trackIndex,
        kind: track.kind,
        clip,
        mediaId: clip.media,
        ...range,
        hidden: track.hidden === true || info?.hasVideo === false,
        muted: track.muted === true || clip.muted === true || info?.hasAudio === false,
      };
    });
    resolved.sort((a, b) => a.start - b.start); // stable: ties keep declaration order
    out.push(...resolved);
  });
  return out;
}

/** End of the last clip or graphics item in seconds; 0 for an empty timeline. */
export function timelineDuration(project: Project): Seconds {
  let end = 0;
  for (const rc of resolveClips(project)) end = Math.max(end, rc.end);
  for (const track of project.tracks) {
    if (track.kind === "graphics") for (const item of track.items) end = Math.max(end, item.at + item.dur);
  }
  return end;
}

/** True when the clip contributes a picture. */
const isVisible = (rc: ResolvedClip): boolean => rc.kind === "video" && !rc.hidden;

/** Splits the clips covering a point into pictures (bottom→top) and audible clips. */
function pick(clips: ResolvedClip[], covers: (rc: ResolvedClip) => boolean): Active {
  const here = clips.filter(covers);
  return { video: here.filter(isVisible), audio: here.filter((rc) => !rc.muted) };
}

/** Clips active at timeline time `t` (half-open: a clip ending at `t` is not active). */
export function activeAt(project: Project, t: Seconds): Active {
  return pick(resolveClips(project), (rc) => rc.start <= t && t < rc.end);
}

/** Source time that plays at timeline time `t` (not clamped to the clip). */
export function sourceTime(rc: ResolvedClip, t: Seconds): Seconds {
  return rc.srcIn + (t - rc.start);
}

/**
 * Where a source range [t0, t1) of one media file appears on the timeline: one entry per clip of that media that
 * shows part of it, clipped to the clip's in/out and snapped to the output frame grid (the same rule as
 * {@link clipFrames}, so a range covering a whole clip maps exactly onto the clip's own edges). Ranges that snap to
 * nothing are left out. Entries come in {@link resolveClips} order; audio-track clips are included (filter on `track`).
 * `track` and `clip` are ids; `from`/`to` are timeline seconds.
 */
export function sourceToTimeline(project: Project, mediaId: string, t0: Seconds, t1: Seconds): { track: string; clip: string; from: Seconds; to: Seconds }[] {
  const out: { track: string; clip: string; from: Seconds; to: Seconds }[] = [];
  const fps = project.output.fps;
  for (const rc of resolveClips(project)) {
    if (rc.mediaId !== mediaId) continue;
    const lo = Math.max(t0, rc.srcIn);
    const hi = Math.min(t1, rc.srcOut);
    if (!(lo < hi)) continue;
    const from = snapToFrame(lo <= rc.srcIn ? rc.start : rc.start + (lo - rc.srcIn), fps);
    const to = snapToFrame(hi >= rc.srcOut ? rc.end : rc.start + (hi - rc.srcIn), fps);
    if (from < to) out.push({ track: rc.trackId, clip: rc.clip.id, from, to });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Frames

/** A frame rate as an exact fraction plus the float every frame computation uses. */
export interface Fps {
  num: number;
  den: number;
  /** `num / den`: the one float value of this rate used by all timeline maths. */
  value: number;
}

/** NTSC base rates n: n·1000/1001 frames per second. */
const NTSC_BASES = [24, 30, 48, 60, 120] as const;
const fpsCache = new Map<number, Fps>();

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * The canonical form of a frame rate: NTSC rates (23.976, 29.97, 47.952, 59.94, 119.88 within
 * ±0.002, or their exact n·1000/1001 floats) become n·1000/1001; integers n/1; anything else
 * round(fps·1000)/1000 (reduced). The project's `fps: 29.97` and the decoder's 30000/1001 thus agree.
 * @throws AiveError FPS_INVALID for non-finite or non-positive rates.
 */
export function canonicalFps(fps: number): Fps {
  const hit = fpsCache.get(fps);
  if (hit) return hit;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new AiveError("FPS_INVALID", `Frame rate must be a number above 0, got ${fps}.`, "Set output.fps to a rate such as 25, 29.97 or 30.", { fps });
  }
  let num: number;
  let den: number;
  const ntsc = NTSC_BASES.find((n) => Math.abs(fps - (n * 1000) / 1001) <= 0.002);
  if (ntsc !== undefined) [num, den] = [ntsc * 1000, 1001];
  else if (Number.isInteger(fps)) [num, den] = [fps, 1];
  else {
    num = Math.max(1, Math.round(fps * 1000));
    const g = gcd(num, 1000);
    [num, den] = [num / g, 1000 / g];
  }
  const result: Fps = { num, den, value: num / den };
  if (fpsCache.size < 1000) fpsCache.set(fps, result);
  return result;
}

/** The rate as an ffmpeg rational string, e.g. `30000/1001` or `25/1` (for `-r`, `fps=`, encoders). */
export function fpsRational(fps: number): string {
  const { num, den } = canonicalFps(fps);
  return `${num}/${den}`;
}

/** Frame boundary nearest to `t`: `t` is first quantised to whole milliseconds, then rounded. */
function toFrame(t: Seconds, fps: number): number {
  return Math.round((Math.round(t * 1000) * canonicalFps(fps).value) / 1000);
}

/** Number of output frames for a duration. */
export function frameCount(duration: Seconds, fps: number): number {
  return toFrame(duration, fps);
}

/** Timeline time shown by output frame `index`. */
export function frameTime(index: number, fps: number): Seconds {
  return index / canonicalFps(fps).value;
}

/** Nearest frame boundary to `t`, in seconds. */
export function snapToFrame(t: Seconds, fps: number): Seconds {
  return toFrame(t, fps) / canonicalFps(fps).value;
}

/**
 * The output frame on screen at time `t`: the frame whose interval [i/fps, (i+1)/fps) contains t.
 * A tiny epsilon makes exact frame starts (e.g. 1/30) map to themselves despite float noise.
 * This is the single rule used by `aive frames`, the preview cursor and the renderer.
 */
export function frameAt(t: Seconds, fps: number): number {
  return Math.max(0, Math.floor(t * canonicalFps(fps).value + 1e-4));
}

/**
 * Source time of the `k`-th frame of a clip whose first frame shows source time `origin`:
 * `origin + k / fps`. The one formula behind {@link sourceTimeAtFrame} and the video reader,
 * so random access and sequential reading compute bit-identical times.
 */
export function clipSourceTime(origin: Seconds, k: number, fps: number): Seconds {
  return origin + k / canonicalFps(fps).value;
}

/** Output frames [first, end) covered by the clip. Empty (first === end) when shorter than half a frame. */
export function clipFrames(rc: ResolvedClip, fps: number): { first: number; end: number } {
  return { first: toFrame(rc.start, fps), end: toFrame(rc.end, fps) };
}

/** Clips active at output frame `i`. */
export function activeAtFrame(project: Project, i: number, fps: number): Active {
  return pick(resolveClips(project), (rc) => {
    const f = clipFrames(rc, fps);
    return f.first <= i && i < f.end;
  });
}

/** Source time of the clip at output frame `i`: `srcIn + (i − first)/fps`, from integers so it never drifts. */
export function sourceTimeAtFrame(rc: ResolvedClip, i: number, fps: number): Seconds {
  return clipSourceTime(rc.srcIn, i - clipFrames(rc, fps).first, fps);
}

/**
 * Maximal runs of frames with the same visible video set, covering `range`
 * (default: the whole timeline). Gaps are spans with `video: []`.
 * Works from clip edge frames, never per frame: O((n + k) log n) for n clips, k spans.
 */
export function spans(project: Project, fps: number, range?: { first: number; end: number }): Span[] {
  const clips = resolveClips(project);
  const first = range?.first ?? 0;
  const end = range?.end ?? frameCount(timelineDuration(project), fps);
  for (const [name, n] of [["first", first], ["end", end]] as const) {
    if (!Number.isInteger(n) || n < 0) {
      throw new AiveError(
        "RANGE_INVALID",
        `Frame range ${name} must be a whole number >= 0, got ${n}.`,
        `Pass frame numbers (integers), e.g. { first: 0, end: 300 }.`,
        { first, end },
      );
    }
  }
  if (first >= end) return [];

  const pictures = clips
    .filter(isVisible)
    .map((rc, layer) => ({ rc, layer, ...clipFrames(rc, fps) }))
    .filter((c) => c.first < c.end && c.end > first && c.first < end);

  // Frame numbers where the visible set can change, inside the range.
  const edges = new Set<number>([first, end]);
  for (const c of pictures) {
    if (c.first > first) edges.add(c.first);
    if (c.end < end) edges.add(c.end);
  }
  const bounds = [...edges].sort((a, b) => a - b);

  // Sweep over clips sorted by start; `layer` restores the bottom→top order of each active set.
  const byStart = [...pictures].sort((a, b) => a.first - b.first);
  let next = 0;
  let live: typeof pictures = [];
  const result: Span[] = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const a = bounds[k]!;
    const b = bounds[k + 1]!;
    while (next < byStart.length && byStart[next]!.first <= a) live.push(byStart[next++]!);
    live = live.filter((c) => c.end > a);
    const video = live.toSorted((x, y) => x.layer - y.layer).map((c) => c.rc);
    const prev = result.at(-1);
    if (prev && prev.video.length === video.length && prev.video.every((rc, j) => rc === video[j])) prev.end = b;
    else result.push({ first: a, end: b, video });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Time text

/** Formats seconds as `m:ss.mmm`, or `h:mm:ss.mmm` from one hour up. */
export function formatTime(t: Seconds): string {
  const sign = t < 0 ? "-" : "";
  const ms = Math.round(Math.abs(t) * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const frac = String(ms % 1000).padStart(3, "0");
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${sign}${h}:${two(m)}:${two(s)}.${frac}` : `${sign}${m}:${two(s)}.${frac}`;
}

const TIME_RE = /^(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d*)?|\.\d+)s?$/;

/** Parses `1:02:03.45`, `02:03.5`, `123.4` or `123.4s` into seconds (rounded to ms). Throws TIME_INVALID. */
export function parseTime(s: string): Seconds {
  const match = TIME_RE.exec(s.trim());
  const [, hours, minutes, seconds] = match ?? [];
  const h = Number(hours ?? 0);
  const m = Number(minutes ?? 0);
  const sec = Number(seconds);
  const colons = minutes !== undefined;
  const outOfRange = (colons && sec >= 60) || (hours !== undefined && m >= 60);
  if (!match || outOfRange) {
    throw new AiveError(
      "TIME_INVALID",
      `Cannot read "${s}" as a time.`,
      `Use seconds ("90.5", "90.5s") or clock form ("1:30.5", "1:02:03.45") with minutes and seconds below 60.`,
      { input: s },
    );
  }
  return (((h * 60 + m) * 60) * 1000 + Math.round(sec * 1000)) / 1000;
}

/** Parses `a-b` (each part as in {@link parseTime}) into [a, b]. Throws RANGE_INVALID unless a < b. */
export function parseRange(s: string): [Seconds, Seconds] {
  const parts = s.split("-");
  const bad = (why: string) =>
    new AiveError("RANGE_INVALID", `Cannot read "${s}" as a time range: ${why}.`, `Write it as "start-end", e.g. "1:02-1:30.5", with start before end.`, { input: s });
  if (parts.length !== 2) throw bad('expected exactly one "-"');
  const a = parseTime(parts[0]!);
  const b = parseTime(parts[1]!);
  if (!(a < b)) throw bad("start must be before end");
  return [a, b];
}
