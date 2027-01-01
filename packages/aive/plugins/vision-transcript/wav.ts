/**
 * Small PCM helpers for transcription: read/write 16-bit mono WAV, measure loudness per 10 ms frame, find the
 * stretches of speech in a chunk, and tighten word times to the sound.
 *
 * Why pieces: Whisper decodes 30-second windows. Its word times drift by seconds and jump by whole seconds when a
 * window holds long silences, and it invents text over silence. So a chunk is cut at every silence of 1.5 s or
 * more; the speech pieces (with 0.3 s of the silence around them) are packed into small windows (up to 12 s) with 0.5 s
 * of digital silence between them, transcribed, and each word is mapped back to the piece holding its midpoint.
 */

/** Sample rate whisper.cpp expects. */
export const WHISPER_RATE = 16000;
/** Loudness is measured per frame of this many seconds. */
export const FRAME_SECONDS = 0.01;
/** Silences at least this long separate speech pieces. */
export const MIN_SPLIT_SECONDS = 1.5;
/** Silence kept on each side of a piece. */
export const PIECE_PAD_SECONDS = 0.3;
/** A piece with less sound than this (seconds) is noise, not speech (short enough to keep one-word answers). */
const MIN_SPEECH_SECONDS = 0.1;
/**
 * Short pieces are packed into windows of at most this many seconds, so whisper's fixed 30-second encoder pass is shared.
 * Measured on the talk fixture: 12 s loses nothing against no packing; 25 s lost words and made word times depend on
 * where the chunk starts (60 s vs 600 s chunks: 60 % instead of 100 % of words at the same time), so do not raise it lightly.
 */
export const WINDOW_SECONDS = 12;
/** Digital silence between two pieces in a window. */
export const WINDOW_GAP_SECONDS = 0.5;
/** A word wholly in silence with a confidence below this is dropped; with more it is kept (moved onto free sound if there is some). */
const SILENT_WORD_P = 0.5;
/** Word thresholds never go above this (dBFS): noisy rooms must not turn speech into silence. */
export const WORD_THRESHOLD_CAP = -45;

/** Mono 16-bit samples. */
export interface Pcm {
  rate: number;
  samples: Int16Array;
}

/** Parses a RIFF/WAVE buffer holding 16-bit mono PCM (what ffmpeg's `pcm_s16le` writes). Throws on anything else. */
export function parseWav(buf: Buffer): Pcm {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let rate = 0;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString("latin1", pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === "fmt ") {
      const format = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      rate = buf.readUInt32LE(body + 4);
      if (format !== 1 || channels !== 1 || buf.readUInt16LE(body + 14) !== 16) throw new Error("WAV is not 16-bit mono PCM");
    } else if (id === "data") {
      if (rate === 0) throw new Error("WAV data before format");
      // A streamed WAV can carry a bogus (0 or 0xFFFFFFFF) size: take what is there.
      const end = size === 0 || body + size > buf.length ? buf.length : body + size;
      const count = (end - body) >> 1;
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = buf.readInt16LE(body + 2 * i);
      return { rate, samples };
    }
    pos = body + size + (size & 1);
  }
  throw new Error("WAV has no data");
}

/** Encodes 16-bit mono PCM as a canonical 44-byte-header WAV. */
export function encodeWav(pcm: Pcm): Buffer {
  const bytes = pcm.samples.length * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVEfmt ", 8, "latin1");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(pcm.rate, 24);
  buf.writeUInt32LE(pcm.rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "latin1");
  buf.writeUInt32LE(bytes, 40);
  for (let i = 0; i < pcm.samples.length; i++) buf.writeInt16LE(pcm.samples[i] as number, 44 + 2 * i);
  return buf;
}

/** Loudness (dBFS, floor -100) of every 10 ms frame. */
export function frameLevels(pcm: Pcm): Float32Array {
  const size = Math.round(pcm.rate * FRAME_SECONDS);
  const frames = Math.ceil(pcm.samples.length / size);
  const out = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const from = f * size;
    const to = Math.min(pcm.samples.length, from + size);
    let sum = 0;
    for (let i = from; i < to; i++) sum += (pcm.samples[i] as number) ** 2;
    const rms = Math.sqrt(sum / Math.max(1, to - from)) / 32768;
    out[f] = rms > 1e-5 ? 20 * Math.log10(rms) : -100;
  }
  return out;
}

/** The level (dBFS) below which `fraction` of the frames lie. */
function percentile(levels: Float32Array, fraction: number): number {
  const sorted = Float32Array.from(levels).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] as number;
}

/**
 * Level below which a frame counts as silent when words are judged (dropped, trimmed): 12 dB above the chunk's noise floor
 * (its quietest tenth) but at most 20 dB below its loud speech (95th percentile, so quiet speakers keep their words),
 * clamped to [-55, {@link WORD_THRESHOLD_CAP}] dBFS. Deliberately low: a missed silence costs little, a cut word a lot.
 */
export function wordThreshold(levels: Float32Array): number {
  if (levels.length === 0) return -55;
  return Math.min(WORD_THRESHOLD_CAP, Math.max(-55, Math.min(percentile(levels, 0.1) + 12, percentile(levels, 0.95) - 20)));
}

/** Level for finding the silences a chunk is split at: 6 dB above {@link wordThreshold}, at most -38 dBFS (splitting needs 1.5 s of silence, so it can afford to be bolder). */
export function splitThreshold(levels: Float32Array): number {
  return Math.min(-38, wordThreshold(levels) + 6);
}

/** 1 for every frame below `threshold`, else 0. */
export function silentFrames(levels: Float32Array, threshold: number): Uint8Array {
  return Uint8Array.from(levels, (l) => (l < threshold ? 1 : 0));
}

/** Silence maps of one chunk: for splitting into pieces and for judging words. */
export interface ChunkSilence {
  split: Uint8Array;
  word: Uint8Array;
  /** False when the audio is so noisy that silence cannot be told (threshold at its cap and most frames below it): then nothing is split or trimmed. */
  reliable: boolean;
}

/** Works out the silence maps of a chunk from its frame levels. */
export function chunkSilence(levels: Float32Array): ChunkSilence {
  const wt = wordThreshold(levels);
  const word = silentFrames(levels, wt);
  const share = levels.length === 0 ? 0 : word.reduce((n, v) => n + v, 0) / levels.length;
  if (wt >= WORD_THRESHOLD_CAP && share > 0.6) {
    const none = new Uint8Array(levels.length);
    return { split: none, word: none, reliable: false };
  }
  return { split: silentFrames(levels, splitThreshold(levels)), word, reliable: true };
}

/** A stretch of speech in a chunk, seconds from the chunk's start. */
export interface SpeechRange {
  t0: number;
  t1: number;
}

/**
 * The speech pieces of a chunk: everything between silences of at least {@link MIN_SPLIT_SECONDS}, plus
 * {@link PIECE_PAD_SECONDS} of the silence on each side (less at the chunk's ends). Pieces with hardly any sound are left out.
 */
export function speechRanges(silent: Uint8Array): SpeechRange[] {
  const minRun = Math.round(MIN_SPLIT_SECONDS / FRAME_SECONDS);
  const pad = Math.round(PIECE_PAD_SECONDS / FRAME_SECONDS);
  const total = silent.length;
  const out: SpeechRange[] = [];
  const add = (from: number, to: number): void => {
    let loud = 0;
    for (let i = from; i < to; i++) loud += 1 - (silent[i] as number);
    if (loud * FRAME_SECONDS >= MIN_SPEECH_SECONDS) out.push({ t0: from * FRAME_SECONDS, t1: to * FRAME_SECONDS });
  };
  let from = 0; // first frame of the current piece
  for (let i = 0; i < total; ) {
    if (silent[i] === 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < total && silent[j] === 1) j++;
    if (j - i >= minRun) {
      add(from, Math.min(total, i + pad));
      from = Math.max(0, j - pad);
    }
    i = j;
  }
  add(from, total);
  return out;
}

/** A silence of this many frames inside a word's span ends the word (the rest belongs to what follows). */
const WORD_GAP_FRAMES = 15;

/**
 * Tightens a word to the sound: Whisper's word ends often run on into a pause and starts can reach back into one.
 * The word starts at its first loud frame, ends where the sound stops (at the first silence of 150 ms or more, or
 * its own end), with 20 ms of margin. Returns null when every frame of the word is silent (nothing was said there).
 * Times are seconds in the same clock as `silent`.
 */
export function snapToSound(t0: number, t1: number, silent: Uint8Array): { t0: number; t1: number } | null {
  let a = Math.max(0, Math.floor(t0 / FRAME_SECONDS));
  if (a >= silent.length) return { t0, t1 };
  let b = Math.min(silent.length, Math.max(a + 1, Math.ceil(t1 / FRAME_SECONDS)));
  const first = a;
  while (a < b && silent[a] === 1) a++;
  if (a === b) return b - first >= 3 ? null : { t0, t1 };
  for (let i = a, quiet = 0; i < b; i++) {
    quiet = silent[i] === 1 ? quiet + 1 : 0;
    if (quiet >= WORD_GAP_FRAMES) {
      b = i - quiet + 1;
      break;
    }
  }
  while (silent[b - 1] === 1) b--;
  const s0 = Math.max(t0, (a - 2) * FRAME_SECONDS);
  return { t0: s0, t1: Math.max(s0, Math.min(t1, (b + 2) * FRAME_SECONDS)) };
}

/** Longest stretch (frames) a relocated word may take. */
const RELOCATED_FRAMES = 35;

/**
 * For a word {@link snapToSound} found wholly in silence (Whisper put it in a pause): moves it onto the sound just
 * before it, up to 1 s back, but only sound after `after` (the end of the last word already placed, so it never lands on
 * sound that belongs to another word), taking at most 0.35 s of the end of that sound. Null when there is none.
 */
export function relocateToSound(t0: number, _t1: number, silent: Uint8Array, after = 0): { t0: number; t1: number } | null {
  const a = Math.max(0, Math.floor(t0 / FRAME_SECONDS));
  const floor = Math.max(0, Math.ceil(after / FRAME_SECONDS));
  for (let i = Math.min(a, silent.length) - 1; i >= Math.max(floor, a - 100); i--) {
    if (silent[i] === 1) continue;
    let from = i;
    while (from > floor && silent[from - 1] === 0 && i + 1 - from < RELOCATED_FRAMES) from--;
    return { t0: from * FRAME_SECONDS, t1: (i + 1) * FRAME_SECONDS };
  }
  return null;
}

/** Farthest (seconds) a word's start is pulled back to the start of the sound it stands on. */
const PULL_BACK_SECONDS = 1;

/**
 * Whisper sometimes starts the first word after a pause late (up to about a second). When the sound that holds `t0`
 * began within {@link PULL_BACK_SECONDS} before it, after a silence, and after `after` (the end of the words placed so far),
 * nobody claims that stretch, so the word starts at the beginning of the sound. Otherwise `t0` is returned unchanged.
 */
export function pullBackToSound(t0: number, silent: Uint8Array, after: number): number {
  const a = Math.floor(t0 / FRAME_SECONDS);
  if (a <= 0 || a >= silent.length || silent[a] === 1) return t0;
  const floor = Math.max(1, Math.ceil(after / FRAME_SECONDS));
  const limit = Math.max(floor, a - Math.round(PULL_BACK_SECONDS / FRAME_SECONDS));
  let i = a;
  while (i > limit && silent[i - 1] === 0) i--;
  const start = i * FRAME_SECONDS;
  return i < a && i >= floor && silent[i - 1] === 1 && a - i >= 15 ? Math.max(0, Math.min(t0, start - 0.02)) : t0;
}

/** How far ahead (seconds) of a silent word's end the start of sound may be for the word to be moved onto it. */
const FORWARD_SECONDS = 0.5;
/** Longest stretch (seconds) a word moved forward takes. */
const FORWARD_TAKE_SECONDS = 0.2;

/**
 * For a confident word {@link snapToSound} found wholly in silence with no free sound before it: whisper often puts the
 * first word of a piece a little early (the piece starts with a silent pad). Moves it onto the first sound that starts
 * within {@link FORWARD_SECONDS} after the word, taking at most {@link FORWARD_TAKE_SECONDS} of it. Null when there is none.
 */
export function relocateForward(t1: number, silent: Uint8Array): { t0: number; t1: number } | null {
  const from = Math.max(0, Math.floor(t1 / FRAME_SECONDS));
  const to = Math.min(silent.length, from + Math.round(FORWARD_SECONDS / FRAME_SECONDS));
  for (let i = from; i < to; i++) {
    if (silent[i] === 1) continue;
    let end = i;
    while (end < silent.length && silent[end] === 0 && end - i < Math.round(FORWARD_TAKE_SECONDS / FRAME_SECONDS)) end++;
    return { t0: i * FRAME_SECONDS, t1: end * FRAME_SECONDS };
  }
  return null;
}

/** A pause at least this long (seconds) around a word makes a confident word without sound to stand on a false one. */
const LONG_SILENCE_SECONDS = 1;

/** Length in seconds of the unbroken silence that contains the span `t0`-`t1` (extended to both sides). */
export function silenceAround(t0: number, t1: number, silent: Uint8Array): number {
  let a = Math.max(0, Math.floor(t0 / FRAME_SECONDS));
  let b = Math.min(silent.length, Math.max(a + 1, Math.ceil(t1 / FRAME_SECONDS)));
  while (a > 0 && silent[a - 1] === 1) a--;
  while (b < silent.length && silent[b] === 1) b++;
  return (b - a) * FRAME_SECONDS;
}

/** A word as whisper gave it, in chunk time, with the whisper segment it came from. */
export interface RawWord {
  w: string;
  t0: number;
  t1: number;
  p: number;
  seg: number;
}

/**
 * Places whisper's words (in run order) on the sound of the chunk: tightens them ({@link snapToSound}); a word wholly in
 * silence is dropped when its confidence is low, else moved onto free sound before it (after the end of the words placed
 * so far, else, in a long pause, onto sound that starts just after it, see {@link relocateForward}); when there is no such sound it is dropped too if the pause around it lasts at least a second (a word claimed
 * in the middle of a long pause, e.g. "finding." at 135.77 in a 3 s pause, has no sound to stand on) and else kept as it was.
 * Other words may overlap the previous one a little (whisper's times are rough); merging the chunks trims those.
 * `changed` counts words dropped or moved because of silence, so the caller can tell a bad silence map from a good one.
 */
export function placeWords(raw: RawWord[], silent: Uint8Array): { words: RawWord[]; changed: number } {
  const words: RawWord[] = [];
  let changed = 0;
  let prevEnd = 0;
  let prevStart = 0;
  for (const r of raw) {
    let fit = snapToSound(r.t0, r.t1, silent);
    if (fit === null) {
      changed++;
      if (r.p < SILENT_WORD_P) continue;
      const moved = relocateToSound(r.t0, r.t1, silent, prevEnd) ?? (silenceAround(r.t0, r.t1, silent) >= LONG_SILENCE_SECONDS ? relocateForward(r.t1, silent) : null);
      // A confident word in a long pause with no free sound near: whisper's time would be a lie, drop it. In a short
      // gap its time is only a little off (whisper's times are rough), so it stays where whisper put it.
      if (moved === null && silenceAround(r.t0, r.t1, silent) >= LONG_SILENCE_SECONDS) continue;
      fit = moved ?? { t0: r.t0, t1: r.t1 };
      if (fit.t0 < prevEnd) continue; // would sit on words already placed
    } else {
      fit = { t0: pullBackToSound(fit.t0, silent, prevEnd), t1: fit.t1 };
      if (fit.t0 < prevStart) fit = { t0: prevStart, t1: Math.max(fit.t1, prevStart) }; // keep the order
    }
    words.push({ ...r, t0: fit.t0, t1: fit.t1 });
    prevStart = fit.t0;
    prevEnd = Math.max(prevEnd, fit.t1);
  }
  return { words, changed };
}

/** One speech piece inside a window: where it sits in the window and in the chunk (seconds). */
export interface WindowEntry {
  compact: number;
  start: number;
  length: number;
}

/** Pieces packed into one whisper input. */
export interface Window {
  entries: WindowEntry[];
  seconds: number;
}

/** Packs consecutive pieces into windows of at most {@link WINDOW_SECONDS} (a longer piece gets its own), {@link WINDOW_GAP_SECONDS} of digital silence between pieces. */
export function buildWindows(ranges: SpeechRange[]): Window[] {
  const windows: Window[] = [];
  for (const r of ranges) {
    const length = r.t1 - r.t0;
    let cur = windows[windows.length - 1];
    if (cur === undefined || cur.seconds + WINDOW_GAP_SECONDS + length > WINDOW_SECONDS) {
      cur = { entries: [], seconds: 0 };
      windows.push(cur);
    }
    const compact = cur.entries.length === 0 ? 0 : cur.seconds + WINDOW_GAP_SECONDS;
    cur.entries.push({ compact, start: r.t0, length });
    cur.seconds = compact + length;
  }
  return windows;
}

/** The audio of a window: its pieces cut from `pcm`, digital silence between. */
export function composeWindow(pcm: Pcm, window: Window): Pcm {
  const out = new Int16Array(Math.round(window.seconds * pcm.rate));
  for (const e of window.entries) {
    const from = Math.round(e.start * pcm.rate);
    const part = pcm.samples.subarray(from, Math.min(pcm.samples.length, from + Math.round(e.length * pcm.rate)));
    out.set(part.subarray(0, Math.min(part.length, out.length - Math.round(e.compact * pcm.rate))), Math.round(e.compact * pcm.rate));
  }
  return { rate: pcm.rate, samples: out };
}

/**
 * Maps a word's times in a window back to chunk time. The word belongs to the piece holding its midpoint (the nearer
 * one when the midpoint falls in a gap) and is clamped into it, so it never straddles the silence between two pieces.
 * `entry` is the index of that piece.
 */
export function mapWindowWord(entries: WindowEntry[], t0: number, t1: number): { t0: number; t1: number; entry: number } {
  const mid = (t0 + t1) / 2;
  let k = 0;
  while (k + 1 < entries.length && (entries[k + 1] as WindowEntry).compact <= mid) k++;
  const cur = entries[k] as WindowEntry;
  const next = entries[k + 1];
  if (next !== undefined && mid > cur.compact + cur.length && next.compact - mid < mid - (cur.compact + cur.length)) k++;
  const e = entries[k] as WindowEntry;
  const clamp = (t: number): number => e.start + Math.min(e.length, Math.max(0, t - e.compact));
  const s0 = clamp(t0);
  return { t0: s0, t1: Math.max(s0, clamp(t1)), entry: k };
}
