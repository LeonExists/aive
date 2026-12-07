// Pure timeline logic for the preview client. No DOM, no fetch: unit-tested from Node.
// Clips are the objects of `/api/state` (already resolved by the server, in layering order).

/**
 * @typedef {Object} ClipInfo
 * @property {string} id
 * @property {string} track  track id
 * @property {number} trackIndex
 * @property {"video"|"audio"} kind
 * @property {string} media  media id
 * @property {number} start  timeline start (s)
 * @property {number} end    timeline end (s, exclusive)
 * @property {number} srcIn
 * @property {number} srcOut
 * @property {boolean} hidden  no picture
 * @property {boolean} muted  no audio
 */

/**
 * @typedef {Object} CursorInfo
 * @property {number} t
 * @property {string} timecode
 * @property {number} frame
 * @property {{id: string, track: string, media: string, srcTime: number, srcTimecode: string} | null} clip
 */

/** Smallest time step treated as "the same moment" (seconds). */
export const EPS = 1e-6;

/**
 * Formats seconds as `m:ss.mmm`, or `h:mm:ss.mmm` from one hour up (same as the CLI).
 * @param {number} t
 * @returns {string}
 */
export function formatTime(t) {
  const sign = t < 0 ? "-" : "";
  const ms = Math.round(Math.abs(t) * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const frac = String(ms % 1000).padStart(3, "0");
  const two = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return h > 0 ? `${sign}${h}:${two(m)}:${two(s)}.${frac}` : `${sign}${m}:${two(s)}.${frac}`;
}

/**
 * Output frame shown at timeline time `t`: the same rule as `frameAt` in `core/timeline.ts`
 * (floor, with a tiny epsilon so exact frame starts survive float noise).
 * @param {number} t
 * @param {number} fps
 * @returns {number}
 */
export const frameAt = (t, fps) => Math.max(0, Math.floor(t * fps + 1e-4));

/**
 * One-line text of a cursor, same wording as `aive cursor`.
 * @param {CursorInfo} c
 * @returns {string}
 */
export function formatCursor(c) {
  const where = c.clip === null ? "no clip (gap)" : `clip ${c.clip.id} on ${c.clip.track}, ${c.clip.media} at ${c.clip.srcTimecode}`;
  return `${c.timecode} (frame ${c.frame}) → ${where}`;
}

/**
 * True when the clip shows a picture (video track, not hidden).
 * @param {ClipInfo} c
 * @returns {boolean}
 */
export const isPicture = (c) => c.kind === "video" && !c.hidden;

/**
 * The topmost visible video clip at time `t` (clips cover [start, end)), or null for a gap.
 * `clips` is in layering order, so the last covering clip wins.
 * @param {ClipInfo[]} clips
 * @param {number} t
 * @returns {ClipInfo | null}
 */
export function clipAt(clips, t) {
  for (let i = clips.length - 1; i >= 0; i--) {
    const c = /** @type {ClipInfo} */ (clips[i]);
    if (isPicture(c) && c.start <= t + EPS && t < c.end - EPS) return c;
  }
  return null;
}

/**
 * The next moment after `t` at which the visible picture can change (a visible clip starts or ends),
 * or null when there is none.
 * @param {ClipInfo[]} clips
 * @param {number} t
 * @returns {number | null}
 */
export function nextBoundary(clips, t) {
  let best = Infinity;
  for (const c of clips) {
    if (!isPicture(c)) continue;
    if (c.start > t + EPS && c.start < best) best = c.start;
    if (c.end > t + EPS && c.end < best) best = c.end;
  }
  return best === Infinity ? null : best;
}

/**
 * The clip that is on screen right after the next boundary following `t` (what to preload), or null.
 * Skips boundaries that lead to a gap or to nothing.
 * @param {ClipInfo[]} clips
 * @param {number} t
 * @returns {ClipInfo | null}
 */
export function nextClip(clips, t) {
  let at = t;
  for (let guard = 0; guard < clips.length * 2 + 2; guard++) {
    const b = nextBoundary(clips, at);
    if (b === null) return null;
    const c = clipAt(clips, b);
    if (c) return c;
    at = b;
  }
  return null;
}

/**
 * Source time of `clip` at timeline time `t`, clamped into the clip's source range.
 * @param {ClipInfo} clip
 * @param {number} t
 * @returns {number}
 */
export function srcTimeOf(clip, t) {
  const s = clip.srcIn + (t - clip.start);
  return Math.min(Math.max(s, clip.srcIn), Math.max(clip.srcIn, clip.srcOut));
}

/**
 * Clamps a time into [0, duration].
 * @param {number} t
 * @param {number} duration
 * @returns {number}
 */
export const clampTime = (t, duration) => Math.min(Math.max(t, 0), Math.max(duration, 0));

/**
 * Horizontal placement of a clip in percent of the timeline width.
 * @param {ClipInfo} c
 * @param {number} duration
 * @returns {{left: number, width: number}}
 */
export function clipBox(c, duration) {
  if (!(duration > 0)) return { left: 0, width: 0 };
  return { left: (c.start / duration) * 100, width: ((c.end - c.start) / duration) * 100 };
}

/**
 * Timeline time at pixel `x` of a lane `width` pixels wide (clamped to [0, duration]).
 * @param {number} x
 * @param {number} width
 * @param {number} duration
 * @returns {number}
 */
export function xToTime(x, width, duration) {
  if (!(width > 0)) return 0;
  return clampTime((x / width) * duration, duration);
}

/**
 * Playhead position in percent of the timeline width.
 * @param {number} t
 * @param {number} duration
 * @returns {number}
 */
export const timeToPercent = (t, duration) => (duration > 0 ? (clampTime(t, duration) / duration) * 100 : 0);

/**
 * Tracks as rows in display order: the topmost track first (like an editor), each with its clips.
 * @param {ClipInfo[]} clips
 * @returns {{id: string, kind: "video"|"audio", trackIndex: number, clips: ClipInfo[]}[]}
 */
export function trackRows(clips) {
  /** @type {Map<string, {id: string, kind: "video"|"audio", trackIndex: number, clips: ClipInfo[]}>} */
  const rows = new Map();
  for (const c of clips) {
    let row = rows.get(c.track);
    if (!row) rows.set(c.track, (row = { id: c.track, kind: c.kind, trackIndex: c.trackIndex, clips: [] }));
    row.clips.push(c);
  }
  return [...rows.values()].sort((a, b) => b.trackIndex - a.trackIndex);
}

const STEPS = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

/**
 * Ruler ticks: a "nice" step so labels are at least `minPx` apart.
 * @param {number} duration
 * @param {number} widthPx
 * @param {number} [minPx]
 * @returns {{t: number, percent: number, label: string}[]}
 */
export function rulerTicks(duration, widthPx, minPx = 80) {
  if (!(duration > 0) || !(widthPx > 0)) return [];
  const pxPerSec = widthPx / duration;
  const step = STEPS.find((s) => s * pxPerSec >= minPx) ?? STEPS[STEPS.length - 1] ?? 3600;
  const ticks = [];
  for (let i = 0; i * step <= duration + EPS; i++) {
    const t = Math.round(i * step * 1000) / 1000;
    ticks.push({ t, percent: (t / duration) * 100, label: formatTime(t) });
  }
  return ticks;
}

/**
 * A stable colour per media id (hue from a string hash).
 * @param {string} media
 * @returns {string} CSS hsl() colour
 */
export function mediaColor(media) {
  let h = 0;
  for (let i = 0; i < media.length; i++) h = (h * 31 + media.charCodeAt(i)) >>> 0;
  return `hsl(${(h * 47) % 360} 55% 38%)`;
}
