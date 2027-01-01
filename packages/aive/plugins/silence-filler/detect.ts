/**
 * Silence-filler detection: pauses (ffmpeg `silencedetect`, cached per media in the analysis store), filler words
 * (from a transcript) and the mapping of both onto timeline cuts.
 *
 * Plugin boundary: runtime access to core only through `ctx.aive`; core is imported for types only.
 */
import type { PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaInfo, Project, Seconds, Silence, Transcript, TranscriptWord } from "../../src/core/types.ts";

/** What {@link detectSilences} needs to know about one media file. */
export interface DetectMedia {
  /** Media id in the project (analysis store key). */
  id: string;
  /** Absolute path of the file to decode. */
  file: string;
  /** Absolute path of the project folder (where the cache lives). */
  projectDir: string;
  /** Probed facts: audio presence, duration, container start time, fingerprint. */
  info: MediaInfo;
}

/** Plugin name as stored in the analysis meta. */
export const PRODUCER = "silence-filler@1.0.0";

/** Rounds to milliseconds. */
const ms = (t: number): number => Math.round(t * 1000) / 1000;

/**
 * Parses the `silence_start` / `silence_end` lines ffmpeg's `silencedetect` prints on stderr.
 * Times are container times; `origin` (the video stream's start) is subtracted to get source times, and
 * a silence that never ends runs to `duration`. Results are clamped to [0, duration] and rounded to ms.
 */
export function parseSilenceLines(lines: string[], origin: Seconds, duration: Seconds): Silence[] {
  const out: Silence[] = [];
  let open: number | undefined;
  const clamp = (t: number): number => ms(Math.min(duration, Math.max(0, t - origin)));
  for (const line of lines) {
    const start = /silence_start:\s*(-?[\d.]+(?:e[-+]?\d+)?)/i.exec(line);
    const end = /silence_end:\s*(-?[\d.]+(?:e[-+]?\d+)?)/i.exec(line);
    if (start) open = clamp(Number(start[1]));
    else if (end) {
      const t1 = clamp(Number(end[1]));
      const t0 = open ?? 0; // an end without a start: the audio began silent
      if (t1 > t0) out.push({ t0, t1 });
      open = undefined;
    }
  }
  if (open !== undefined && duration > open) out.push({ t0: open, t1: ms(duration) });
  return out;
}

/** Shortest pause that is detected and cached; `--min` filters from this afterwards, so tuning it never decodes again. */
export const DETECT_FLOOR = 0.2;

/**
 * Silences of a media file's audio in SOURCE time (the video stream's origin is 0, so times match frames), at least
 * `minSilence` long. Detected down to {@link DETECT_FLOOR} and cached per `noiseDb` as analysis kind `silences`
 * (params `{ noiseDb, minSilence: 0.2 }`), then filtered by `minSilence`. Media without audio give `[]`.
 * Honours `opts.signal`; progress goes to `ctx.aive.progress`.
 */
export async function detectSilences(
  ctx: PluginContext,
  media: DetectMedia,
  opts: { noiseDb: number; minSilence: number; signal?: AbortSignal },
): Promise<Silence[]> {
  const a = ctx.aive;
  const { info } = media;
  if (!info.hasAudio) return [];
  const keep = (all: Silence[]): Silence[] => all.filter((s) => s.t1 - s.t0 >= opts.minSilence - 1e-9);
  const key = { fingerprint: info.fingerprint, params: { noiseDb: opts.noiseDb, minSilence: DETECT_FLOOR } };
  const cached = await a.analysis.readAnalysis<Silence[]>(media.projectDir, media.id, "silences", key);
  if (cached !== null) return keep(cached);

  const lines: string[] = [];
  const signal = opts.signal ?? ctx.signal;
  // -copyts keeps container times (the basis of the video stream origin `info.startTime`, as in the audio mixer).
  await a.ffmpeg.run(
    ["-nostats", "-threads", "2", "-copyts", "-i", media.file, "-map", "0:a:0", "-vn", "-af", `silencedetect=noise=${opts.noiseDb}dB:d=${DETECT_FLOOR}`, "-f", "null", "-"],
    {
      ...(signal === undefined ? {} : { signal }),
      onStderrLine: (line) => {
        if (line.includes("silence_")) lines.push(line);
      },
      onProgress: (s) => a.progress(`silences ${media.id}`, info.duration > 0 ? Math.min(1, s / info.duration) : 0),
    },
  );
  const silences = parseSilenceLines(lines, info.startTime ?? 0, info.duration);
  await a.analysis.writeAnalysis(media.projectDir, media.id, "silences", silences, { ...key, producer: PRODUCER });
  return keep(silences);
}

// ---------------------------------------------------------------------------
// Fillers

/**
 * Built-in filler words per transcript language (ISO code). Deliberately short: "er" (a German pronoun) and "mm"
 * are real words or too ambiguous, so they are never in a built-in list.
 */
export const BUILTIN_FILLERS: Readonly<Record<string, readonly string[]>> = {
  en: ["um", "uh", "uhm", "erm", "hmm", "ah"],
  de: ["äh", "ähm", "öhm", "hm"],
};

/** The filler words to remove from a transcript of `language`: the user's override list, else the built-in one. */
export function fillerWordsFor(language: string, override: readonly string[]): { words: string[]; source: "setting" | "builtin" | "none" } {
  if (override.length > 0) return { words: [...override], source: "setting" };
  const words = BUILTIN_FILLERS[language.toLowerCase().split(/[-_]/)[0] ?? ""];
  return words === undefined ? { words: [], source: "none" } : { words: [...words], source: "builtin" };
}

/** A run of filler words in source time. */
export interface FillerRange {
  t0: Seconds;
  t1: Seconds;
  /** The filler words of the run, as written in the transcript, joined by spaces (e.g. "um" or "um, uh"). */
  text: string;
  /** Number of filler words in the run. */
  words: number;
  /** Earliest and latest time a cut for this run may reach: the end of the word before and the start of the word after. */
  bounds: [Seconds, Seconds];
}

/** Lower-case letters and digits only, so "Um," and "um" compare equal. */
const normalise = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Word ranges of the transcript whose whole word (case and punctuation ignored) is in `fillers`.
 * Directly adjacent filler words merge into one range. `bounds` stops a cut at the neighbouring real words.
 */
export function findFillers(transcript: Transcript, fillers: readonly string[]): FillerRange[] {
  const wanted = new Set(fillers.map(normalise).filter((f) => f !== ""));
  const { words } = transcript;
  const out: FillerRange[] = [];
  let prevIndex = -2;
  words.forEach((word, i) => {
    if (!wanted.has(normalise(word.w))) return;
    const last = out.at(-1);
    if (last !== undefined && prevIndex === i - 1) {
      last.t1 = Math.max(last.t1, word.t1);
      last.text += ` ${word.w.trim()}`;
      last.words++;
    } else {
      out.push({ t0: word.t0, t1: word.t1, text: word.w.trim(), words: 1, bounds: [words[i - 1]?.t1 ?? 0, Number.POSITIVE_INFINITY] });
    }
    out.at(-1)!.bounds[1] = words[i + 1]?.t0 ?? Number.POSITIVE_INFINITY;
    prevIndex = i;
  });
  return out;
}

/** What is said just before and after a source range: `…"and that's it" ▸ "so next"…` (for lists shown to the user). */
export function wordsAround(transcript: Transcript, t0: Seconds, t1: Seconds, count = 3): string {
  return contextOf(transcript.words, t0, t1, count);
}

/** {@link wordsAround} on a plain word list. */
function contextOf(words: readonly TranscriptWord[], t0: Seconds, t1: Seconds, count = 3): string {
  const slack = 0.05;
  const before: string[] = [];
  const after: string[] = [];
  for (const w of words) {
    if (w.t1 <= t0 + slack) before.push(w.w.trim());
    else if (w.t0 >= t1 - slack && after.length < count) after.push(w.w.trim());
  }
  const left = before.slice(-count).join(" ");
  const right = after.join(" ");
  return `…${left === "" ? "(start)" : `"${left}"`} ▸ ${right === "" ? "(end)" : `"${right}"`}…`;
}

// ---------------------------------------------------------------------------
// Timeline cuts

/** A source range to remove. */
export interface SourceRange {
  t0: Seconds;
  t1: Seconds;
  /** Filler word(s), or the words around a silence; carried into the cut. */
  text?: string;
  /** Fillers: how many words the range holds (default 1). */
  words?: number;
  /** Fillers: the cut may not reach beyond these source times (the neighbouring words). */
  bounds?: [Seconds, Seconds];
}

/** Source ranges of one media and what they are. */
export interface MediaRanges {
  mediaId: string;
  ranges: SourceRange[];
  kind: "silence" | "filler";
  /**
   * Silences: the media's transcript words. Then each cut's `text` is built from the words of the clip that holds it
   * (words outside the clip, e.g. removed by an earlier cut, are not shown) instead of the range's own `text`.
   */
  words?: readonly TranscriptWord[];
}

/** One cut on the timeline. */
export interface TimelineCut {
  /** Timeline range [t0, t1), on the frame grid. */
  t0: Seconds;
  t1: Seconds;
  kind: "silence" | "filler";
  media: string;
  /** The detected source range behind the cut (before padding). */
  source: [Seconds, Seconds];
  text?: string;
  /** Filler words removed by this cut (also when a longer pause absorbed them, so the kind is "silence"). */
  words?: number;
}

/** A detected range that was not cut because every clip showing it is silent (muted, or volume 0). */
export interface SkippedRange {
  kind: "silence" | "filler";
  media: string;
  source: [Seconds, Seconds];
  /** Ids of the silent clips that show it. */
  clips: string[];
  /** Fillers: how many words the range holds. */
  words?: number;
}

/** Shortest cut kept, in output frames. */
export const MIN_CUT_FRAMES = 2;

/**
 * Turns source ranges into timeline cuts. Each range is shrunk by `pad` on both sides when it is a silence
 * (so a bit of the pause stays), or grown by `fillerPad` when it is a filler (the word plus a hair, but never into
 * the neighbouring words: see `bounds`), mapped through every clip of that media whose audio is heard (not muted,
 * volume above 0), dropped when shorter than 2 frames, and overlapping or touching cuts are merged (a merged cut takes the kind
 * and text of its longest part, a filler on a tie). Silences shorter than `minSilence` are ignored. Ranges whose
 * clips are all silent are returned in `skipped` (so the user can be told). The cuts are sorted by time.
 */
export function planTimelineCuts(
  ctx: PluginContext,
  project: Project,
  perMedia: MediaRanges[],
  opts: { pad: number; minSilence?: number; fillerPad?: number },
): { cuts: TimelineCut[]; skipped: SkippedRange[] } {
  const { sourceToTimeline, resolveClips } = ctx.aive.timeline;
  const resolved = resolveClips(project);
  const byKey = new Map(resolved.map((rc) => [`${rc.trackId}\u0000${rc.clip.id}`, rc]));
  const audible = new Set(resolved.filter((rc) => !rc.muted && (rc.clip.volume ?? 1) > 0).map((rc) => `${rc.trackId}\u0000${rc.clip.id}`));
  const minLen = MIN_CUT_FRAMES / project.output.fps - 1e-6;
  const fillerPad = opts.fillerPad ?? 0.05;
  const found: TimelineCut[] = [];
  const skipped: SkippedRange[] = [];
  for (const { mediaId, ranges, kind, words } of perMedia) {
    for (const r of ranges) {
      if (kind === "silence" && r.t1 - r.t0 < (opts.minSilence ?? 0) - 1e-9) continue;
      const s0 = kind === "silence" ? r.t0 + opts.pad : Math.max(r.bounds?.[0] ?? 0, r.t0 - fillerPad, 0);
      const s1 = kind === "silence" ? r.t1 - opts.pad : Math.min(r.bounds?.[1] ?? Number.POSITIVE_INFINITY, r.t1 + fillerPad);
      if (!(s0 < s1)) continue;
      const hits = sourceToTimeline(project, mediaId, s0, s1);
      const heard = hits.filter((h) => audible.has(`${h.track}\u0000${h.clip}`));
      if (heard.length === 0 && hits.length > 0) {
        skipped.push({ kind, media: mediaId, source: [r.t0, r.t1], clips: [...new Set(hits.map((h) => h.clip))], ...(kind === "filler" ? { words: r.words ?? 1 } : {}) });
        continue;
      }
      for (const hit of heard) {
        if (hit.to - hit.from < minLen) continue;
        const rc = byKey.get(`${hit.track}\u0000${hit.clip}`);
        // A pause is seen through the clip that holds it: its part of the pause, and the words of that clip around it.
        const inClip = kind === "silence" && rc !== undefined;
        const source: [Seconds, Seconds] = inClip ? [Math.max(r.t0, rc.srcIn), Math.min(r.t1, rc.srcOut)] : [r.t0, r.t1];
        const text = inClip && words !== undefined
          ? contextOf(words.filter((w) => (w.t0 + w.t1) / 2 >= rc.srcIn && (w.t0 + w.t1) / 2 < rc.srcOut), source[0], source[1])
          : r.text;
        found.push({
          t0: hit.from, t1: hit.to, kind, media: mediaId, source,
          ...(text === undefined ? {} : { text }),
          ...(kind === "filler" ? { words: r.words ?? 1 } : {}),
        });
      }
    }
  }
  found.sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1);
  const merged: TimelineCut[] = [];
  let longest = 0; // length of the longest part of the cut being built: it decides the kind and text
  for (const cut of found) {
    const last = merged.at(-1);
    const len = cut.t1 - cut.t0;
    if (last === undefined || cut.t0 > last.t1 + 1e-9) {
      merged.push({ ...cut });
      longest = len;
      continue;
    }
    last.t1 = Math.max(last.t1, cut.t1);
    if (cut.words !== undefined) last.words = (last.words ?? 0) + cut.words;
    if (cut.media === last.media) last.source = [Math.min(last.source[0], cut.source[0]), Math.max(last.source[1], cut.source[1])];
    if (len > longest || (len === longest && cut.kind === "filler")) {
      longest = len;
      last.kind = cut.kind;
      if (cut.text === undefined) delete last.text;
      else last.text = cut.text;
    }
  }
  return { cuts: merged, skipped };
}

/** {@link planTimelineCuts} without the skipped ranges. */
export function toTimelineCuts(ctx: PluginContext, project: Project, perMedia: MediaRanges[], opts: { pad: number; minSilence?: number; fillerPad?: number }): TimelineCut[] {
  return planTimelineCuts(ctx, project, perMedia, opts).cuts;
}

/**
 * Keeps protected timeline ranges out of the cuts: a pause is shortened or split around them, a filler word that
 * touches one is dropped whole (half a word sounds worse than the word). Pieces under 2 frames go.
 * `affected` counts the cuts that a range changed or removed.
 */
export function applyKeep(cuts: TimelineCut[], keeps: [Seconds, Seconds][], fps: number): { cuts: TimelineCut[]; affected: number } {
  const minLen = MIN_CUT_FRAMES / fps - 1e-6;
  const out: TimelineCut[] = [];
  let affected = 0;
  for (const cut of cuts) {
    const hit = keeps.filter(([a, b]) => a < cut.t1 && b > cut.t0);
    if (hit.length === 0) {
      out.push(cut);
      continue;
    }
    affected++;
    if (cut.kind === "filler") continue;
    let pieces: [Seconds, Seconds][] = [[cut.t0, cut.t1]];
    for (const [a, b] of hit) pieces = pieces.flatMap(([p, q]): [Seconds, Seconds][] => (a < q && b > p ? [[p, Math.min(a, q)], [Math.max(b, p), q]] : [[p, q]]));
    for (const [p, q] of pieces) if (q - p >= minLen) out.push({ ...cut, t0: p, t1: q });
  }
  return { cuts: out, affected };
}
