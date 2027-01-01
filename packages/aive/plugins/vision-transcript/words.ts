/**
 * Pure helpers over a transcript: normalised phrase search, segments cut to a time window, and the mapping of source
 * time to timeline time through a clip (the frame-consistent rule the renderer uses). No I/O.
 *
 * Every time is labelled by its callers: "source" = the media file's own clock, "timeline" = the edited result.
 */
import type { AiveSdk } from "../../src/core/plugin-api.ts";
import type { ResolvedClip } from "../../src/core/timeline.ts";
import type { Project, Transcript, TranscriptWord } from "../../src/core/types.ts";

// ---------------------------------------------------------------------------
// normalised words

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** English number words 0-19 and the tens, by word. */
const NUMBER_WORDS = new Map<string, number>([...ONES.map((w, n): [string, number] => [w, n]), ...TENS.flatMap((w, i): [string, number][] => (w === "" ? [] : [[w, i * 10]]))]);

/** A normalised piece and the index of the transcript word it came from. */
export interface Token {
  text: string;
  word: number;
  /** When the piece spans several words ("twenty one" = "21"), the index of the last of them. */
  last?: number;
}

/**
 * Writes numbers one way so "thirty percent" and "30%" (or "one second" and "1 second") match: the English words for
 * 0-100 become digits ("twenty one" and "twenty-one" -> "21", "one hundred" -> "100"); digits stay as they are.
 */
function canonicalNumbers(toks: readonly Token[]): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const n = NUMBER_WORDS.get(t.text);
    if (n === undefined) {
      const prev = out.at(-1);
      if (t.text === "hundred" && prev !== undefined && prev.text === "1") out[out.length - 1] = { text: "100", word: prev.word, last: t.last ?? t.word };
      else out.push(t);
      continue;
    }
    const next = toks[i + 1];
    const ones = next === undefined ? undefined : NUMBER_WORDS.get(next.text);
    if (n >= 20 && ones !== undefined && ones >= 1 && ones <= 9) {
      out.push({ text: String(n + ones), word: t.word, last: next!.last ?? next!.word });
      i++;
    } else out.push({ text: String(n), word: t.word, ...(t.last === undefined ? {} : { last: t.last }) });
  }
  return out;
}

/** The lower-case pieces of a text, apostrophes dropped, `%` as "percent", everything else that is not a letter or digit a separator. */
function rawPieces(text: string): string[] {
  return text.toLowerCase().replace(/['’]/g, "").replace(/%/g, " percent ").split(/[^\p{L}\p{N}]+/u).filter((t) => t !== "");
}

/** The normalised pieces of a text: lower case, apostrophes dropped, punctuation ignored, numbers written as digits, `%` as "percent". */
export function tokens(text: string): string[] {
  return canonicalNumbers(rawPieces(text).map((t) => ({ text: t, word: 0 }))).map((t) => t.text);
}

/**
 * The normalised pieces of every word of a transcript, each pointing back to its word (`base` is added to the index,
 * for a slice of a longer list). Numbers spread over several words ("twenty", "one") are merged into one piece.
 */
export function transcriptTokens(words: readonly TranscriptWord[], base = 0): Token[] {
  return canonicalNumbers(words.flatMap((w, word) => rawPieces(w.w).map((text) => ({ text, word: word + base }))));
}

/** A run of transcript words (indices, both included). */
export interface WordRun {
  first: number;
  last: number;
}

/** Every non-overlapping place where the normalised `phrase` occurs in `toks`, in order. */
export function findPhrase(toks: readonly Token[], phrase: readonly string[]): WordRun[] {
  const out: WordRun[] = [];
  if (phrase.length === 0) return out;
  for (let i = 0; i + phrase.length <= toks.length; i++) {
    if (phrase.every((p, k) => toks[i + k]!.text === p)) {
      out.push({ first: toks[i]!.word, last: toks[i + phrase.length - 1]!.last ?? toks[i + phrase.length - 1]!.word });
      i += phrase.length - 1;
    }
  }
  return out;
}

/** Phrases longer than this many words are not looked up by similarity (it would be slow and meaningless). */
const MAX_SIMILAR_WORDS = 12;

/**
 * The stretch of the transcript most like `phrase` (same number of words, a few letters different), or undefined when
 * nothing is close: the "did you mean" of a phrase search.
 */
export function closestRun(toks: readonly Token[], phrase: readonly string[], closest: AiveSdk["suggest"]["closest"]): (WordRun & { text: string }) | undefined {
  const n = phrase.length;
  if (n === 0 || n > MAX_SIMILAR_WORDS || toks.length < n) return undefined;
  const windows = new Map<string, WordRun>();
  for (let i = 0; i + n <= toks.length; i++) {
    const text = toks.slice(i, i + n).map((t) => t.text).join(" ");
    if (!windows.has(text)) windows.set(text, { first: toks[i]!.word, last: toks[i + n - 1]!.last ?? toks[i + n - 1]!.word });
  }
  const best = closest(phrase.join(" "), windows.keys());
  return best === undefined ? undefined : { ...windows.get(best)!, text: best };
}

/** For each word index, the index of the segment that holds it (or -1). */
export function segmentOfWords(transcript: Transcript): Int32Array {
  const of = new Int32Array(transcript.words.length).fill(-1);
  transcript.segments.forEach((seg, i) => {
    for (let w = seg.words[0]; w < Math.min(seg.words[1], of.length); w++) of[w] = i;
  });
  return of;
}

// ---------------------------------------------------------------------------
// segments cut to a window

/** A sentence-like run of words after cutting to a window. Times are in the clock of the window (source unless mapped). */
export interface Piece {
  t0: number;
  t1: number;
  text: string;
  words: TranscriptWord[];
}

/**
 * The transcript's segments restricted to the words whose middle lies in [lo, hi) (source seconds). A segment entirely
 * inside keeps its own text; a partly inside one is rebuilt from the words that are.
 */
export function piecesIn(transcript: Transcript, lo: number, hi: number): Piece[] {
  const out: Piece[] = [];
  for (const seg of transcript.segments) {
    const all = transcript.words.slice(seg.words[0], seg.words[1]);
    const kept = all.filter((w) => (w.t0 + w.t1) / 2 >= lo && (w.t0 + w.t1) / 2 < hi);
    if (kept.length === 0) continue;
    const text = kept.length === all.length ? seg.text.replace(/\s+/g, " ").trim() : kept.map((w) => w.w).join(" ");
    out.push({ t0: kept[0]!.t0, t1: kept[kept.length - 1]!.t1, text, words: kept });
  }
  return out;
}

// ---------------------------------------------------------------------------
// source time <-> timeline time through a clip

/** A clip with its frame-snapped place on the timeline: the mapping between source time and timeline time. */
export interface ClipMap {
  rc: ResolvedClip;
  /** Timeline time of the clip's first frame (its start snapped to the output frame grid). */
  start: number;
  /** Timeline time just after the clip's last frame. */
  end: number;
}

const round3 = (t: number): number => Math.round(t * 1000) / 1000;

/** The frame-snapped place of a clip: its first frame shows `srcIn` (the renderer's rule), so that is where source time 0 of the clip maps. */
export function clipMap(a: AiveSdk, project: Project, rc: ResolvedClip): ClipMap {
  const fps = project.output.fps;
  const f = a.timeline.clipFrames(rc, fps);
  return { rc, start: round3(a.timeline.frameTime(f.first, fps)), end: round3(a.timeline.frameTime(f.end, fps)) };
}

/** Timeline time of source time `s` in the clip, clamped to the clip's extent. */
export function toTimeline(m: ClipMap, s: number): number {
  return round3(Math.min(m.end, Math.max(m.start, m.start + (s - m.rc.srcIn))));
}

/** Source time shown at timeline time `t` in the clip, clamped to the clip's source range. */
export function toSource(m: ClipMap, t: number): number {
  return round3(Math.min(m.rc.srcOut, Math.max(m.rc.srcIn, m.rc.srcIn + (t - m.start))));
}

/** The clips of video and audio tracks in timeline order (start, then track). */
export function clipsInOrder(a: AiveSdk, project: Project): ResolvedClip[] {
  return a.timeline.resolveClips(project).toSorted((x, y) => x.start - y.start || x.trackIndex - y.trackIndex);
}

/** What is said inside one clip, in timeline time. */
export interface ClipSaid {
  clip: string;
  track: string;
  media: string;
  /** Source range of the clip and of what is shown of it. */
  source: [number, number];
  /** Timeline range of the clip (frame-snapped). */
  timeline: [number, number];
  segments: { t0: number; t1: number; text: string; source: [number, number]; words: { w: string; t0: number; t1: number }[] }[];
}

/**
 * What a clip says, cut to the clip (and to an optional timeline window) and mapped to timeline time: each word's
 * times go through the clip, so they line up with the frames the renderer shows.
 */
export function saidInClip(m: ClipMap, transcript: Transcript, window?: [number, number]): ClipSaid {
  const lo = toSource(m, window === undefined ? m.start : Math.max(m.start, window[0]));
  const hi = toSource(m, window === undefined ? m.end : Math.min(m.end, window[1]));
  const segments = piecesIn(transcript, lo, hi).map((p) => ({
    t0: toTimeline(m, p.t0),
    t1: toTimeline(m, p.t1),
    text: p.text,
    source: [p.t0, p.t1] as [number, number],
    words: p.words.map((w) => ({ w: w.w, t0: toTimeline(m, w.t0), t1: toTimeline(m, w.t1) })),
  }));
  return { clip: m.rc.clip.id, track: m.rc.trackId, media: m.rc.mediaId, source: [m.rc.srcIn, m.rc.srcOut], timeline: [m.start, m.end], segments };
}

/** Where a source range appears on the timeline, through the clips that satisfy `keep` (e.g. audible ones). */
export function timelineSpots(a: AiveSdk, project: Project, media: string, t0: number, t1: number, keep: (rc: ResolvedClip) => boolean): { clip: string; track: string; from: number; to: number }[] {
  const byId = new Map(a.timeline.resolveClips(project).map((rc) => [rc.clip.id, rc]));
  return a.timeline.sourceToTimeline(project, media, t0, t1).filter((s) => {
    const rc = byId.get(s.clip);
    return rc !== undefined && keep(rc);
  });
}

// ---------------------------------------------------------------------------
// sentences and loose matching

/** A sentence of the transcript: a run of words (indices, both included) with its source range and text. */
export interface Sentence {
  first: number;
  last: number;
  t0: number;
  t1: number;
  text: string;
}

/** Gap between two words (seconds) that starts a new sentence even without punctuation. */
const SENTENCE_GAP = 1;

const QUOTES = /^["'“”‘’«»\s]+|["'“”‘’«»\s]+$/g;

/**
 * Splits the words into sentences: after a word ending in `.`, `!`, `?` or `…` (closing quotes allowed), or where the
 * silence between two words is longer than 1 s. Whisper segments are not used: they often end mid-sentence or hold several.
 */
export function sentences(words: readonly TranscriptWord[]): Sentence[] {
  const out: Sentence[] = [];
  let first = 0;
  const close = (last: number): void => {
    const run = words.slice(first, last + 1);
    out.push({ first, last, t0: words[first]!.t0, t1: words[last]!.t1, text: run.map((w) => w.w).join(" ").replace(/\s+/g, " ").replace(QUOTES, "") });
    first = last + 1;
  };
  for (let i = 0; i < words.length; i++) {
    const endsSentence = /[.!?…]["'”’)\]]*$/.test(words[i]!.w);
    const gap = i + 1 < words.length && words[i + 1]!.t0 - words[i]!.t1 > SENTENCE_GAP;
    if (endsSentence || gap) close(i);
  }
  if (first < words.length) close(words.length - 1);
  return out;
}

/** Words that carry no meaning in a "find" query written as a sentence (English and German). */
const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "at", "by", "for", "with", "from", "into", "about", "my", "me", "mine", "our", "i", "we", "you", "your",
  "it", "is", "are", "was", "were", "be", "am", "this", "that", "these", "those", "where", "when", "while", "which", "what", "who", "part", "bit", "moment",
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer", "ich", "mich", "mir", "mein", "meine", "meinen", "meinem", "meiner",
  "du", "ist", "sind", "war", "wo", "wenn", "und", "oder", "zu", "zum", "zur", "im", "am", "auf", "bei", "mit", "von", "vom", "fuer", "für", "teil", "stelle",
]);

/**
 * The words of a normalised query that say what to look for: stop words ("the part where I look at my phone" ->
 * look, phone) are dropped. A query that is only stop words is kept whole.
 */
export function contentWords(query: readonly string[]): string[] {
  const kept = query.filter((q) => !STOP_WORDS.has(q));
  return kept.length > 0 ? kept : [...query];
}

/** How a query matched a run of tokens. */
export interface Located {
  /** Every matched query word is in the text as a whole word. */
  exact: boolean;
  /** All query words also appear together, in order. */
  contiguous: boolean;
  /** How many of the query's words were found. */
  matched: number;
  /** Matched query words / words of the text: higher = more focused. */
  density: number;
  /** Word index range (of the tokens' `word`) spanned by the matched words. */
  first: number;
  last: number;
}

/** A query word matches a text word loosely when it is inside it (phone in smartphone) or a short stem of it (phones vs phone). */
const looselyMatches = (q: string, t: string): boolean => (q.length >= 3 && t.length > q.length && t.includes(q)) || (t.length >= 4 && q.length > t.length && q.length - t.length <= 2 && q.startsWith(t));

/**
 * Finds the query words in `toks`: each as a whole word, or else loosely (see {@link looselyMatches}). Null when fewer
 * than `minMatched` (default: all) are found. The span runs from the first to the last matched word.
 */
export function locate(query: readonly string[], toks: readonly Token[], minMatched: number = query.length): Located | null {
  if (query.length === 0 || toks.length === 0) return null;
  let exact = true;
  let matched = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const q of query) {
    let at = toks.find((t) => t.text === q);
    if (at === undefined) {
      const loose = toks.find((t) => looselyMatches(q, t.text));
      if (loose === undefined) continue;
      exact = false;
      at = loose;
    }
    matched++;
    first = Math.min(first, at.word);
    last = Math.max(last, at.last ?? at.word);
  }
  if (matched === 0 || matched < minMatched) return null;
  const run = exact && matched === query.length ? findPhrase(toks, query)[0] : undefined;
  return { exact, contiguous: run !== undefined, matched, density: matched / toks.length, first: run?.first ?? first, last: run?.last ?? last };
}
