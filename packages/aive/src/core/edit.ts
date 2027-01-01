/**
 * Pure timeline edit operations (trim, split, remove, deleteRange, move, pack, roughCut) on the project data. Core owns them so plugins (cut, silence-filler, …) use them through `ctx.aive.edit`.
 *
 * Every operation takes a project and returns `{ project, summary }`: a NEW project (the input is
 * never changed) and a one-line human description that the CLI uses as the changelog "what".
 * All times are seconds, rounded to whole milliseconds. Clip semantics (SPEC.md §3.2): a clip plays
 * source [in, out) at timeline `at` and occupies [at, at + out - in); ranges are half-open.
 * User errors throw {@link AiveError} with a hint.
 */
import { AiveError } from "./errors.ts";
import { closest } from "./suggest.ts";
import { clipRange, formatTime } from "./timeline.ts";
import type { AudioTrack, Clip, GraphicsItem, GraphicsTrack, Project, Seconds, Track, VideoTrack } from "./types.ts";

/** Result of every operation. */
export interface OpResult {
  /** The edited copy; the input project is untouched. */
  project: Project;
  /** One line describing what happened, e.g. `Split c1 at 0:12.400 into c1 and c4`. */
  summary: string;
}

/** A track that holds media clips. */
type ClipTrack = VideoTrack | AudioTrack;

/** Tolerance for comparing times (below the millisecond grid). */
const EPS = 1e-6;

/** Rounds seconds to whole milliseconds (no float noise). */
const r3 = (t: Seconds): number => Math.round(t * 1000) / 1000;

const isClipTrack = (t: Track): t is ClipTrack => t.kind !== "graphics";
const clone = (project: Project): Project => structuredClone(project);

/** `−3.200 s` / `+1.500 s`. */
const delta = (d: Seconds): string => `${d < 0 ? "−" : "+"}${Math.abs(d).toFixed(3)} s`;

/** `0:12.400–0:58.100`. */
const span = (a: Seconds, b: Seconds): string => `${formatTime(a)}–${formatTime(b)}`;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------
// Lookup

/** All clips of video and audio tracks, in declaration order. */
function allClips(project: Project): Clip[] {
  return project.tracks.filter(isClipTrack).flatMap((t) => t.clips);
}

/** Every id in use in the project: tracks, clips and graphics items share one namespace. */
function allIds(project: Project): string[] {
  return project.tracks.flatMap((t) => [t.id, ...(t.kind === "graphics" ? t.items.map((i) => i.id) : t.clips.map((c) => c.id))]);
}

/** Next free clip id `c<N>`: one more than the highest `c<number>` id used by any track, clip or graphics item. */
export function nextClipId(project: Project): string {
  let max = 0;
  for (const id of allIds(project)) {
    const m = /^c(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `c${max + 1}`;
}

/** Returns a function that hands out fresh clip ids (`c<N>`), one per call. */
function idAllocator(project: Project): () => string {
  let n = Number(nextClipId(project).slice(1));
  return () => `c${n++}`;
}

/** A clip together with the track holding it. */
interface Located {
  track: ClipTrack;
  clip: Clip;
}

/** Finds a clip by id. Throws CLIP_NOT_FOUND with a "did you mean" suggestion. */
function locate(project: Project, clipId: string): Located {
  for (const track of project.tracks) {
    if (!isClipTrack(track)) continue;
    const clip = track.clips.find((c) => c.id === clipId);
    if (clip) return { track, clip };
  }
  const guess = closest(clipId, allClips(project).map((c) => c.id));
  throw new AiveError(
    "CLIP_NOT_FOUND",
    `No clip "${clipId}" in the project.${guess ? ` Did you mean \`${guess}\`?` : ""}`,
    guess ? `Use \`${guess}\`, or read the clip ids from tracks[].clips[].id in project.aive.json.` : "Read the clip ids from tracks[].clips[].id in project.aive.json.",
    { clip: clipId, ...(guess ? { didYouMean: guess } : {}) },
  );
}

/** Finds a track by id. Throws TRACK_NOT_FOUND with a "did you mean" suggestion. */
function findTrack(project: Project, trackId: string): Track {
  const track = project.tracks.find((t) => t.id === trackId);
  if (track) return track;
  const ids = project.tracks.map((t) => t.id);
  const guess = closest(trackId, ids);
  throw new AiveError(
    "TRACK_NOT_FOUND",
    `No track "${trackId}" in the project.${guess ? ` Did you mean \`${guess}\`?` : ""}`,
    `Tracks in this project: ${ids.join(", ") || "(none)"}.`,
    { track: trackId, tracks: ids, ...(guess ? { didYouMean: guess } : {}) },
  );
}

/** Finds a video or audio track. Throws TRACK_KIND_INVALID for graphics tracks. */
function findClipTrack(project: Project, trackId: string): ClipTrack {
  const track = findTrack(project, trackId);
  if (!isClipTrack(track)) {
    throw new AiveError("TRACK_KIND_INVALID", `Track "${trackId}" is a graphics track and holds no media clips.`, "Pick a video or audio track.", { track: trackId });
  }
  return track;
}

/** Start/end of every clip of a track with defaults applied; `at` order, ties in declaration order. */
function inTimeOrder(project: Project, track: ClipTrack): { clip: Clip; start: Seconds; end: Seconds }[] {
  return track.clips
    .map((clip) => ({ clip, ...clipRange(clip, project) }))
    .sort((a, b) => a.start - b.start);
}

/** Shifts clips starting at or after `from` (except `except`) by `by` seconds. Returns how many moved. */
function shiftLater(track: ClipTrack, except: Clip | undefined, from: Seconds, by: Seconds): number {
  let n = 0;
  for (const c of track.clips) {
    if (c === except || c.at < from - EPS) continue;
    c.at = r3(c.at + by);
    n++;
  }
  return n;
}

/** Text for the ripple part of a summary. */
function rippleNote(ripple: boolean, trackId: string, moved: number, by: Seconds): string {
  if (!ripple) return "no ripple";
  if (moved === 0 || by === 0) return `ripple: no later clips on ${trackId} to move`;
  return `ripple: later clips on ${trackId} moved ${delta(by)}`;
}

function badRange(message: string, hint: string, details?: Record<string, unknown>): AiveError {
  return new AiveError("RANGE_INVALID", message, hint, details);
}

function checkFinite(name: string, v: number): void {
  if (!Number.isFinite(v)) throw badRange(`${name} must be a number, got ${v}.`, "Pass times in seconds.", { [name]: v });
}

// ---------------------------------------------------------------------------
// trim

/**
 * Sets the source in/out of a clip (omitted bounds stay). The clip keeps its timeline start `at`.
 * With `ripple`, later clips on the same track move by the change in length.
 */
export function trim(project: Project, clipId: string, opts: { in?: Seconds; out?: Seconds; ripple: boolean }): OpResult {
  if (opts.in === undefined && opts.out === undefined) {
    throw new AiveError("TRIM_EMPTY", "Nothing to trim: neither a new in nor a new out was given.", "Pass `in` and/or `out` (`--in <t>` / `--out <t>`).", { clip: clipId });
  }
  const p = clone(project);
  const { track, clip } = locate(p, clipId);
  const { srcIn, srcOut, end } = clipRange(clip, p);
  const newIn = r3(opts.in ?? srcIn);
  const newOut = r3(opts.out ?? srcOut);
  checkFinite("in", newIn);
  checkFinite("out", newOut);
  const mediaDur = p.media[clip.media]?.info?.duration;
  if (newIn < 0 || !(newOut > newIn) || (mediaDur !== undefined && newOut > mediaDur + EPS)) {
    throw badRange(
      `Cannot trim ${clipId} to ${span(newIn, newOut)}: need 0 <= in < out${mediaDur === undefined ? "" : ` <= ${formatTime(mediaDur)} (the media length)`}.`,
      "Give an in before the out, both inside the source media.",
      { clip: clipId, in: newIn, out: newOut, ...(mediaDur === undefined ? {} : { mediaDuration: mediaDur }) },
    );
  }
  const by = r3(newOut - newIn - (srcOut - srcIn));
  if (!opts.ripple && by > 0) {
    // Without ripple the clip may only grow into free space.
    const nextStart = Math.min(...track.clips.filter((c) => c !== clip && c.at >= end - EPS).map((c) => c.at), Infinity);
    const free = r3(nextStart - end);
    if (nextStart !== Infinity && by > free + EPS) {
      throw badRange(
        `Trimming ${clipId} to ${span(newIn, newOut)} would make it ${by.toFixed(3)} s longer and overlap the next clip on ${track.id}, which starts ${free.toFixed(3)} s after it ends.`,
        `Use ripple (\`--ripple\`) so later clips move, or lengthen the clip by at most ${free.toFixed(3)} s.`,
        { clip: clipId, longerBy: by, freeSpace: free },
      );
    }
  }
  clip.in = newIn;
  clip.out = newOut;
  const moved = opts.ripple && by !== 0 ? shiftLater(track, clip, end, by) : 0;
  return { project: p, summary: `Trimmed ${clipId} to ${span(newIn, newOut)} (${rippleNote(opts.ripple, track.id, moved, by)})` };
}

// ---------------------------------------------------------------------------
// split

/**
 * Splits a clip at timeline time `t` into two clips. The first keeps the id, the second gets the next
 * free `c<N>` id and is placed right after it. All other properties (effects, transform, volume…) are copied.
 * `t` must lie strictly inside the clip, otherwise SPLIT_OUTSIDE_CLIP.
 */
export function split(project: Project, clipId: string, t: Seconds): OpResult {
  const p = clone(project);
  const { track, clip } = locate(p, clipId);
  const at = r3(t);
  checkFinite("t", at);
  const { srcIn, srcOut, start, end } = clipRange(clip, p);
  if (!(at > start + EPS && at < end - EPS)) {
    throw new AiveError(
      "SPLIT_OUTSIDE_CLIP",
      `Cannot split ${clipId} at ${formatTime(at)}: the clip covers ${span(start, end)} and a split must fall strictly inside it.`,
      at <= start + EPS ? "To remove material before this point use `trim --in`; a split at the very start would create an empty clip." : "To remove material after this point use `trim --out`; a split at the very end would create an empty clip.",
      { clip: clipId, t: at, start, end },
    );
  }
  const cut = r3(srcIn + (at - start));
  const second: Clip = { ...structuredClone(clip), id: idAllocator(p)(), in: cut, out: srcOut, at };
  clip.in = srcIn;
  clip.out = cut;
  track.clips.splice(track.clips.indexOf(clip) + 1, 0, second);
  return { project: p, summary: `Split ${clipId} at ${formatTime(at)} into ${clipId} (${span(srcIn, cut)}) and ${second.id} (${span(cut, srcOut)})` };
}

// ---------------------------------------------------------------------------
// remove

/** Deletes a clip. With `ripple`, later clips on its track move left by its length. */
export function remove(project: Project, clipId: string, opts: { ripple: boolean }): OpResult {
  const p = clone(project);
  const { track, clip } = locate(p, clipId);
  const { start, end } = clipRange(clip, p);
  track.clips.splice(track.clips.indexOf(clip), 1);
  const by = r3(start - end);
  const moved = opts.ripple ? shiftLater(track, undefined, end, by) : 0;
  return { project: p, summary: `Removed ${clipId} (${span(start, end)} on ${track.id}; ${rippleNote(opts.ripple, track.id, moved, by)})` };
}

// ---------------------------------------------------------------------------
// deleteRange

/** What happened to the items of the tracks in a range delete. */
interface Counts {
  removed: number;
  trimmed: number;
  split: number;
  moved: number;
}

/** Removes timeline range [a, b) from one clip track. */
function cutClipTrack(p: Project, track: ClipTrack, a: Seconds, b: Seconds, ripple: boolean, newId: () => string, n: Counts): void {
  const width = r3(b - a);
  const out: Clip[] = [];
  for (const clip of track.clips) {
    const { srcIn, srcOut, start, end } = clipRange(clip, p);
    if (end <= a + EPS) {
      out.push(clip);
    } else if (start >= b - EPS) {
      if (ripple) {
        clip.at = r3(clip.at - width);
        n.moved++;
      }
      out.push(clip);
    } else if (start >= a - EPS && end <= b + EPS) {
      n.removed++;
    } else if (start < a - EPS && end > b + EPS) {
      // Spans the whole range: keep the head, add a tail clip.
      const tail: Clip = { ...structuredClone(clip), id: newId(), in: r3(srcIn + (b - start)), out: srcOut, at: ripple ? a : b };
      clip.in = srcIn;
      clip.out = r3(srcIn + (a - start));
      out.push(clip, tail);
      n.split++;
    } else if (start < a - EPS) {
      clip.in = srcIn;
      clip.out = r3(srcIn + (a - start));
      out.push(clip);
      n.trimmed++;
    } else {
      clip.in = r3(srcIn + (b - start));
      clip.out = srcOut;
      clip.at = ripple ? a : b;
      out.push(clip);
      n.trimmed++;
    }
  }
  track.clips = out;
}

/**
 * Removes timeline range [a, b) from a graphics track. Items cannot be split: one spanning the whole
 * range just gets shorter when `ripple` is on, and stays unchanged otherwise.
 */
function cutGraphicsTrack(track: GraphicsTrack, a: Seconds, b: Seconds, ripple: boolean, n: Counts): void {
  const width = r3(b - a);
  const out: GraphicsItem[] = [];
  for (const item of track.items) {
    const start = item.at;
    const end = r3(item.at + item.dur);
    if (end <= a + EPS) {
      out.push(item);
    } else if (start >= b - EPS) {
      if (ripple) {
        item.at = r3(item.at - width);
        n.moved++;
      }
      out.push(item);
    } else if (start >= a - EPS && end <= b + EPS) {
      n.removed++;
    } else if (start < a - EPS && end > b + EPS) {
      if (ripple) {
        item.dur = r3(item.dur - width);
        n.trimmed++;
      }
      out.push(item);
    } else if (start < a - EPS) {
      item.dur = r3(a - start);
      out.push(item);
      n.trimmed++;
    } else {
      item.at = ripple ? a : b;
      item.dur = r3(end - b);
      out.push(item);
      n.trimmed++;
    }
  }
  track.items = out;
}

/** Validates and rounds one range to the millisecond grid. */
function checkedRange(a: Seconds, b: Seconds): [Seconds, Seconds] {
  const from = r3(a);
  const to = r3(b);
  checkFinite("a", from);
  checkFinite("b", to);
  if (from < 0 || !(from < to)) {
    throw badRange(`Cannot delete ${span(from, to)}: need 0 <= start < end.`, "Write the range as start-end with start before end, e.g. 1:00-1:30.", { a: from, b: to });
  }
  return [from, to];
}

/** Deletes the given ranges (already checked, sorted and non-overlapping) from the tracks; later ranges first so earlier times stay valid. */
function deleteRangesIn(p: Project, ranges: [Seconds, Seconds][], opts: { ripple: boolean; tracks?: string[] }): { targets: Track[]; counts: Counts } {
  const targets: Track[] = opts.tracks
    ? [...new Set(opts.tracks)].map((id) => findTrack(p, id))
    : p.tracks.filter((t) => isClipTrack(t) || opts.ripple);
  const counts: Counts = { removed: 0, trimmed: 0, split: 0, moved: 0 };
  const newId = idAllocator(p);
  for (const [from, to] of ranges.toReversed()) {
    for (const track of targets) {
      if (isClipTrack(track)) cutClipTrack(p, track, from, to, opts.ripple, newId, counts);
      else cutGraphicsTrack(track, from, to, opts.ripple, counts);
    }
  }
  return { targets, counts };
}

/** `2 removed, 1 trimmed, …` for the counts of a delete (empty parts left out). */
function describeCounts(counts: Counts, ripple: boolean, shifted: string): string {
  const parts = [
    counts.removed > 0 ? `${counts.removed} removed` : "",
    counts.trimmed > 0 ? `${counts.trimmed} trimmed` : "",
    counts.split > 0 ? `${counts.split} split` : "",
    ripple && counts.moved > 0 ? `${counts.moved} moved${shifted}` : "",
  ].filter((s) => s !== "");
  return parts.length > 0 ? parts.join(", ") : "no clips affected";
}

/**
 * Deletes timeline range [a, b) from the given tracks (default: every video and audio track, plus the
 * graphics tracks when `ripple` is on). Clips inside are removed, clips crossing an edge are trimmed, a clip
 * spanning the whole range is split in two (the second part gets a new id). With `ripple`, everything at or
 * after `b` on those tracks moves left by b − a. Pass `tracks` to limit the edit: tracks you leave out are not
 * touched, not even rippled, so pass all linked tracks (e.g. picture and sound) together.
 */
export function deleteRange(project: Project, a: Seconds, b: Seconds, opts: { ripple: boolean; tracks?: string[] }): OpResult {
  const [from, to] = checkedRange(a, b);
  const p = clone(project);
  const { targets, counts } = deleteRangesIn(p, [[from, to]], opts);
  const where = targets.map((t) => t.id).join(", ") || "no tracks";
  return { project: p, summary: `Deleted ${span(from, to)} on ${where} (${opts.ripple ? "ripple" : "no ripple"}: ${describeCounts(counts, opts.ripple, ` ${delta(-r3(to - from))}`)})` };
}

/**
 * Deletes several timeline ranges in one edit with one summary. Ranges are in the ORIGINAL timeline (before any of
 * them is deleted); overlapping or touching ones are merged, then they are applied from the last to the first so
 * ripple never shifts a range that is still to come. Same track rules as {@link deleteRange}.
 */
export function deleteRanges(project: Project, ranges: [Seconds, Seconds][], opts: { ripple: boolean; tracks?: string[] }): OpResult {
  if (ranges.length === 0) throw badRange("No ranges to delete.", "Pass at least one start-end range.", {});
  const merged: [Seconds, Seconds][] = [];
  for (const [from, to] of ranges.map(([a, b]) => checkedRange(a, b)).sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = merged.at(-1);
    if (last !== undefined && from <= last[1] + EPS) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  if (merged.length === 1) return deleteRange(project, merged[0]![0], merged[0]![1], opts);
  const p = clone(project);
  const { targets, counts } = deleteRangesIn(p, merged, opts);
  const total = r3(merged.reduce((sum, [a, b]) => sum + (b - a), 0));
  const shown = merged.length <= 4 ? merged.map(([a, b]) => span(a, b)).join(", ") : `${span(...merged[0]!)}, …, ${span(...merged.at(-1)!)}`;
  const where = targets.map((t) => t.id).join(", ") || "no tracks";
  return { project: p, summary: `Deleted ${plural(merged.length, "range")} (${total.toFixed(3)} s: ${shown}) on ${where} (${opts.ripple ? "ripple" : "no ripple"}: ${describeCounts(counts, opts.ripple, "")})` };
}

// ---------------------------------------------------------------------------
// pack / move

/** Lays the clips of `ordered` back to back, the first at `startAt`. */
function layOut(p: Project, ordered: Clip[], startAt: Seconds): void {
  let at = startAt;
  for (const clip of ordered) {
    const { srcIn, srcOut } = clipRange(clip, p);
    clip.at = r3(at);
    at = r3(at + (srcOut - srcIn));
  }
}

/** Number and total length of the gaps between clips (given in timeline order). */
function gapTotal(items: { start: Seconds; end: Seconds }[]): { gaps: number; total: Seconds } {
  let gaps = 0;
  let total = 0;
  let end = items[0]?.start ?? 0;
  for (const it of items) {
    if (it.start > end + EPS) {
      gaps++;
      total += it.start - end;
    }
    end = Math.max(end, it.end);
  }
  return { gaps, total: r3(total) };
}

/** Closes all gaps on a track, keeping the clip order. The first clip stays where it is. */
export function pack(project: Project, trackId: string): OpResult {
  const p = clone(project);
  const track = findClipTrack(p, trackId);
  const items = inTimeOrder(p, track);
  const { gaps, total } = gapTotal(items);
  const ordered = items.map((i) => i.clip);
  layOut(p, ordered, items[0]?.start ?? 0);
  track.clips = ordered;
  const summary = gaps === 0 ? `Packed ${trackId}: already back to back, nothing to close` : `Packed ${trackId}: closed ${plural(gaps, "gap")} (${total.toFixed(3)} s in total)`;
  return { project: p, summary };
}

/**
 * Moves a clip within its track: before another clip, after another clip, or to a 0-based position
 * (`index` 0 = first). Then PACKS the track: clips are laid out back to back, starting at the track's
 * earliest clip start, in the new order. Gaps on that track are closed as a side effect.
 */
export function move(project: Project, clipId: string, where: { before?: string; after?: string; index?: number }): OpResult {
  const given = [where.before, where.after, where.index].filter((v) => v !== undefined).length;
  if (given !== 1) {
    throw new AiveError("MOVE_TARGET_INVALID", "Give exactly one of before, after or index.", "E.g. `aive cut move c3 --before c1`, `--after c2` or `--index 0`.", { clip: clipId });
  }
  const p = clone(project);
  const { track, clip } = locate(p, clipId);
  const items = inTimeOrder(p, track);
  const earliest = items[0]?.start ?? 0;
  const rest = items.map((i) => i.clip).filter((c) => c !== clip);
  const oldIndex = items.findIndex((i) => i.clip === clip);

  let newIndex: number;
  let described: string;
  if (where.index !== undefined) {
    if (!Number.isInteger(where.index) || where.index < 0 || where.index >= items.length) {
      throw badRange(`Index ${where.index} is outside track ${track.id}, which has ${plural(items.length, "clip")}.`, `Use a whole number from 0 to ${items.length - 1} (0 = first).`, { index: where.index, clips: items.length });
    }
    newIndex = where.index;
    described = `to position ${newIndex} on ${track.id}`;
  } else {
    const refId = (where.before ?? where.after)!;
    if (refId === clipId) {
      throw new AiveError("MOVE_TARGET_INVALID", `Cannot move ${clipId} relative to itself.`, "Name a different clip.", { clip: clipId });
    }
    const ref = locate(p, refId).clip;
    const refPos = rest.indexOf(ref);
    if (refPos < 0) {
      throw new AiveError("MOVE_TARGET_INVALID", `Clip ${refId} is not on track ${track.id} (${clipId} is), so ${clipId} cannot be moved next to it.`, "Pick a clip on the same track; moving between tracks is not supported.", { clip: clipId, target: refId });
    }
    newIndex = where.before !== undefined ? refPos : refPos + 1;
    described = `${where.before !== undefined ? "before" : "after"} ${refId}`;
  }
  rest.splice(newIndex, 0, clip);
  layOut(p, rest, earliest);
  track.clips = rest;
  const note = oldIndex === newIndex ? " (already there; track packed)" : "";
  return { project: p, summary: `Moved ${clipId} ${described}; packed ${track.id} (now ${rest.map((c) => c.id).join(" ")})${note}` };
}

// ---------------------------------------------------------------------------
// roughCut

/**
 * Builds a sequence of clips from source ranges of one media: one clip per range, in the given order,
 * back to back from 0 (or after the last clip of the track when `append`). Without `append` the track's
 * existing clips are replaced. Default track: the first video track. Ranges may repeat or be out of order.
 */
export function roughCut(project: Project, opts: { media: string; ranges: [Seconds, Seconds][]; track?: string; append?: boolean }): OpResult {
  const p = clone(project);
  if (!(opts.media in p.media)) {
    const guess = closest(opts.media, Object.keys(p.media));
    throw new AiveError(
      "MEDIA_NOT_FOUND",
      `No media "${opts.media}" in the project.${guess ? ` Did you mean \`${guess}\`?` : ""}`,
      `Media ids: ${Object.keys(p.media).join(", ") || "(none, import with `aive import`)"}.`,
      { media: opts.media, ...(guess ? { didYouMean: guess } : {}) },
    );
  }
  if (opts.ranges.length === 0) {
    throw badRange("A rough cut needs at least one source range.", "Pass ranges like `0:10-0:25,1:00-1:30`.");
  }
  const mediaDur = p.media[opts.media]?.info?.duration;
  const ranges = opts.ranges.map(([x, y]): [Seconds, Seconds] => [r3(x), r3(y)]);
  for (const [x, y] of ranges) {
    checkFinite("range start", x);
    checkFinite("range end", y);
    if (x < 0 || !(x < y) || (mediaDur !== undefined && y > mediaDur + EPS)) {
      throw badRange(
        `Source range ${span(x, y)} is not valid for ${opts.media}${mediaDur === undefined ? "" : ` (length ${formatTime(mediaDur)})`}.`,
        "Each range needs 0 <= start < end <= the media length.",
        { media: opts.media, range: [x, y], ...(mediaDur === undefined ? {} : { mediaDuration: mediaDur }) },
      );
    }
  }
  let track: ClipTrack;
  if (opts.track !== undefined) {
    track = findClipTrack(p, opts.track);
  } else {
    const first = p.tracks.find((t): t is VideoTrack => t.kind === "video");
    if (!first) throw new AiveError("TRACK_NOT_FOUND", "The project has no video track to put the rough cut on.", "Add a video track, or pass `track`.", { tracks: p.tracks.map((t) => t.id) });
    track = first;
  }
  let at = 0;
  if (opts.append) {
    for (const { end } of inTimeOrder(p, track)) at = Math.max(at, end);
  } else {
    track.clips = [];
  }
  const newId = idAllocator(p);
  const startAt = at;
  for (const [x, y] of ranges) {
    track.clips.push({ id: newId(), media: opts.media, in: x, out: y, at: r3(at) });
    at = r3(at + (y - x));
  }
  const shown = ranges.slice(0, 3).map(([x, y]) => span(x, y)).join(", ");
  const more = ranges.length > 3 ? `, +${ranges.length - 3} more` : "";
  const how = opts.append ? `appended at ${formatTime(startAt)}` : "replacing the track's clips";
  return { project: p, summary: `Rough cut on ${track.id}: ${plural(ranges.length, "clip")} from ${opts.media} (${shown}${more}), ${how}; adds ${formatTime(at - startAt)}` };
}
