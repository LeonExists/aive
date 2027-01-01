/**
 * Transcription with whisper.cpp (SPEC.md §3.5): word-timestamped transcript of one media file, cached per media
 * fingerprint and parameters in the analysis store.
 *
 * How it works. The audio is cut into chunks of `chunkSeconds` (each decoded with 2.5 s of context on both sides, so
 * neighbours overlap by 5 s), aligned to the video stream's origin like the renderer's audio so transcript times line
 * up with frames. Per chunk: extract 16 kHz mono WAV, cut it at silences of 1.5 s or more into speech pieces (see
 * wav.ts for why), run whisper-cli on all pieces (one process per batch, so the model loads once), offset the word
 * times, tighten word edges to the sound, save the chunk as JSON. Finished chunks survive an abort and are reused by
 * the next run. Finally the chunks are merged (a word belongs to the chunk whose own region holds its midpoint) and
 * stored; scratch files are removed.
 *
 * Language: a `.en` model or a configured language is used as is; with "auto" the longest piece of the first chunk
 * with speech is run with "auto" and every other piece (and later chunk) follows the language it found.
 *
 * Only `ctx.aive` is used from core (see docs/dev/conventions.md "Writing plugins").
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import type { PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaRef, Transcript, TranscriptSegment, TranscriptWord } from "../../src/core/types.ts";
import { buildWindows, chunkSilence, composeWindow, encodeWav, frameLevels, mapWindowWord, parseWav, placeWords, speechRanges, WHISPER_RATE, type RawWord, type Window } from "./wav.ts";

/** Version of this plugin (keep equal to `aive-plugin.json`; a test checks). */
export const PLUGIN_VERSION = "1.0.0";
/** Bumped when chunk results would differ for the same input: old scratch chunks are then ignored. */
const CHUNK_FORMAT = "c2";
/** Algorithm version in the cache key: bumped whenever transcripts would differ for the same input. */
export const ALGORITHM = 4;
/** Language detection: how many windows may try, and the confidence needed. */
const MAX_DETECT_TRIES = 3;
const DETECT_MIN_P = 0.5;
/** When more than this share of a chunk's words had to be dropped or moved (and there are enough words), the silence map is distrusted. */
const MAX_CHANGED_SHARE = 0.2;
const MIN_WORDS_FOR_FALLBACK = 10;
/** Context decoded on each side of a chunk's own region (neighbours overlap by twice this). */
const CONTEXT_SECONDS = 2.5;
/** A last chunk shorter than this is folded into the previous one. */
const MIN_TAIL_SECONDS = 2;
/** Words shorter than this (seconds) are lengthened to the next word's start. */
const MIN_WORD_SECONDS = 0.05;
/** Shortest chunkSeconds accepted. */
const MIN_CHUNK_SECONDS = 10;
/** whisper-cli binary using the GPU (opt-in through the `transcript.gpu` setting). */
const GPU_TOOL = "whisper-cli-metal";

/** The media to transcribe (same fields as an import hook gets). */
export interface TranscribeMedia {
  id: string;
  /** File aive decodes (the normalized copy when there is one). */
  file: string;
  ref: MediaRef;
  projectDir: string;
}

/** Parameters of a transcription; they (not `signal`) are the cache key. */
export interface TranscribeOptions {
  /** Whisper model name, e.g. "tiny.en", "base", "small". */
  model: string;
  /** Language code or "auto". */
  language: string;
  /** Length of each chunk's own region, seconds. Part of the cache key: silence thresholds are per chunk, so results depend on it slightly. */
  chunkSeconds: number;
  signal?: AbortSignal;
  /** whisper-cli threads (not part of the cache key); default half the cores, at most 8. */
  threads?: number;
}

/** One finished chunk as kept in the scratch folder. Times are source seconds. */
export interface ChunkData {
  format: string;
  index: number;
  /** Language whisper used or detected; null when the chunk had no speech and whisper did not run. */
  language: string | null;
  words: TranscriptWord[];
  /** Index ranges [first, end) into `words`. */
  segments: [number, number][];
}

/** The part of the timeline a chunk is responsible for: words whose midpoint lies in [own0, own1). */
export interface ChunkPlan {
  /** Audio decoded for this chunk (own region plus context). */
  from: number;
  to: number;
  own0: number;
  own1: number;
}

/** Splits `[0, duration]` into chunks of `step` seconds with {@link CONTEXT_SECONDS} of context around each. */
export function planChunks(duration: number, step: number): ChunkPlan[] {
  const count = Math.max(1, Math.ceil((duration - MIN_TAIL_SECONDS) / step));
  return Array.from({ length: count }, (_, i) => {
    const own0 = i === 0 ? 0 : i * step;
    const own1 = i === count - 1 ? duration : (i + 1) * step;
    return { from: Math.max(0, own0 - CONTEXT_SECONDS), to: Math.min(duration, own1 + CONTEXT_SECONDS), own0, own1 };
  });
}

/** Words and segments (word index ranges) of one whisper run, in the time of the audio whisper was given. */
export interface ParsedRun {
  language: string;
  words: TranscriptWord[];
  segments: [number, number][];
}

/** Token texts that are markers, not speech: `[_BEG_]`, `[_TT_123]`, `<|en|>`. */
const SPECIAL_TOKEN = /^(\[_[^\]]*\]|<\|.*\|>)$/;
/** A segment that is only an annotation such as "[BLANK_AUDIO]", "(music)" or music notes. */
const ANNOTATION_SEGMENT = /^[\s♪*]*[[(][^\])]*[\])][\s♪*]*$|^[\s♪*]+$/u;
/** Rounds seconds to milliseconds. */
const ms = (t: number): number => Math.round(t * 1000) / 1000;
/** Text without a single letter or digit. */
const NO_WORD_CHARS = /^[^\p{L}\p{N}]*$/u;

/**
 * Parses whisper-cli's `-ojf` JSON into words. `raw` must be the file read as **latin1**: whisper writes token texts
 * byte-wise, so one character can be split over two tokens; tokens are joined as bytes and decoded per word.
 * Punctuation joins the previous word; word times come from the first and last token, confidence is the mean token
 * probability; segments that are only annotations ("[BLANK_AUDIO]") are dropped.
 */
export function parseWhisperJson(raw: string): ParsedRun {
  const doc = JSON.parse(raw) as {
    result?: { language?: string };
    transcription?: { tokens?: { text: string; offsets: { from: number; to: number }; p: number }[] }[];
  };
  const words: TranscriptWord[] = [];
  const segments: [number, number][] = [];
  for (const seg of doc.transcription ?? []) {
    const segWords: TranscriptWord[] = [];
    let bytes: Buffer[] = [];
    let t0 = 0;
    let t1 = 0;
    let ps: number[] = [];
    let allPs: number[] = [];
    const flush = (): void => {
      if (bytes.length === 0) return;
      const text = Buffer.concat(bytes).toString("utf8").trim();
      bytes = [];
      const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
      const p = mean(ps.length > 0 ? ps : allPs);
      ps = [];
      allPs = [];
      if (text === "") return;
      const prev = segWords[segWords.length - 1];
      if (NO_WORD_CHARS.test(text) && prev !== undefined) prev.w += text; // punctuation sticks to the word before it
      else segWords.push({ w: text, t0, t1: Math.max(t0, t1), p: Math.round(p * 1000) / 1000 });
    };
    for (const tok of seg.tokens ?? []) {
      if (SPECIAL_TOKEN.test(tok.text)) continue;
      const from = tok.offsets.from / 1000;
      const to = tok.offsets.to / 1000;
      if (tok.text.startsWith(" ") || bytes.length === 0) {
        flush();
        t0 = from;
      }
      bytes.push(Buffer.from(tok.text, "latin1"));
      t1 = to;
      allPs.push(tok.p);
      if (!NO_WORD_CHARS.test(Buffer.from(tok.text, "latin1").toString("utf8"))) ps.push(tok.p);
    }
    flush();
    // A segment that starts with punctuation-only words (an opening quote) gives them to the next word.
    while (segWords.length > 1 && NO_WORD_CHARS.test((segWords[0] as TranscriptWord).w)) {
      const [lead, next] = segWords as [TranscriptWord, TranscriptWord];
      next.w = lead.w + next.w;
      segWords.shift();
    }
    // Whisper often gives a word no length (from == to): let it run to the next word, at most 0.2 s.
    segWords.forEach((w, i) => {
      if (w.t1 - w.t0 >= MIN_WORD_SECONDS) return;
      const next = segWords[i + 1];
      w.t1 = ms(Math.max(w.t1, Math.min(w.t0 + 0.2, next !== undefined && next.t0 > w.t1 ? next.t0 : w.t0 + 0.1)));
    });
    const text = segWords.map((w) => w.w).join(" ");
    if (segWords.length === 0 || ANNOTATION_SEGMENT.test(text)) continue;
    segments.push([words.length, words.length + segWords.length]);
    words.push(...segWords);
  }
  return { language: doc.result?.language ?? "en", words, segments };
}

/**
 * Merges chunk results into one transcript: each word is taken from the chunk whose own region holds its midpoint,
 * all words are sorted, clamped to `[0, duration]` and made non-overlapping, segments are rebuilt from the words kept.
 */
export function mergeChunks(chunks: ChunkData[], plans: ChunkPlan[], duration: number): { words: TranscriptWord[]; segments: TranscriptSegment[] } {
  const items: { w: TranscriptWord; seg: string }[] = [];
  chunks.forEach((chunk, ci) => {
    const plan = plans[ci] as ChunkPlan;
    const own0 = ci === 0 ? -Infinity : plan.own0;
    const own1 = ci === chunks.length - 1 ? Infinity : plan.own1;
    chunk.segments.forEach(([a, b], si) => {
      for (let k = a; k < b; k++) {
        const w = chunk.words[k] as TranscriptWord;
        const mid = (w.t0 + w.t1) / 2;
        if (mid >= own0 && mid < own1) items.push({ w: { ...w }, seg: `${ci}:${si}` });
      }
    });
  });
  items.sort((x, y) => x.w.t0 - y.w.t0 || x.w.t1 - y.w.t1);
  let prev: TranscriptWord | undefined;
  for (const { w } of items) {
    w.t0 = Math.min(duration, Math.max(0, w.t0));
    w.t1 = Math.min(duration, Math.max(w.t0, w.t1));
    if (prev !== undefined && w.t0 < prev.t1) prev.t1 = Math.max(prev.t0, w.t0);
    prev = w;
  }
  const words: TranscriptWord[] = [];
  const segments: TranscriptSegment[] = [];
  let current: string | undefined;
  for (const { w, seg } of items) {
    const last = segments[segments.length - 1];
    if (last !== undefined && seg === current) {
      last.words[1]++;
      last.t1 = w.t1;
      last.text += ` ${w.w}`;
    } else {
      segments.push({ t0: w.t0, t1: w.t1, text: w.w, words: [words.length, words.length + 1] });
      current = seg;
    }
    words.push(w);
  }
  for (const s of segments) s.t1 = (words[s.words[1] - 1] as TranscriptWord).t1; // prev.t1 may have shrunk after the segment was closed
  return { words, segments };
}

/** Empty transcript (no audio, or no speech): language "none". */
function emptyTranscript(model: string, language: string): Transcript {
  return { language, model, words: [], segments: [] };
}

/** Eight hex digits of the SHA-1 of the parameters, for the scratch folder name. */
function paramsHash(opts: TranscribeOptions): string {
  return createHash("sha1").update(JSON.stringify([CHUNK_FORMAT, opts.model, opts.language, opts.chunkSeconds])).digest("hex").slice(0, 8);
}

const pad = (n: number): string => String(n).padStart(4, "0");

/** ffmpeg arguments that write the chunk's audio as 16 kHz mono 16-bit WAV, aligned to the video stream's origin. */
export function extractArgs(file: string, info: { startTime?: number; sampleRate?: number }, plan: ChunkPlan, out: string): string[] {
  const samples = Math.round((plan.to - plan.from) * WHISPER_RATE);
  const start = (info.startTime ?? 0) + plan.from; // container time of the chunk's first sample
  const end = (info.startTime ?? 0) + plan.to;
  const rate = info.sampleRate ?? WHISPER_RATE;
  const first = Math.round(start * rate);
  // Same alignment as the renderer's audio: -copyts keeps container times; aresample pads a late-starting audio stream with silence.
  const filters = [
    `atrim=start_pts=${first}`,
    `aresample=${WHISPER_RATE}:first_pts=${first}`,
    `atrim=start=${start.toFixed(6)}:end=${end.toFixed(6)}`,
    "asetpts=PTS-STARTPTS",
    `apad=whole_len=${samples}`,
    `atrim=end_sample=${samples}`,
  ];
  return [
    "-loglevel", "error", "-nostats", "-copyts", "-seek_timestamp", "1", "-noaccurate_seek",
    ...(start - 1 > 0 ? ["-ss", (start - 1).toFixed(6)] : []),
    "-i", file, "-map", "0:a:0", "-af", filters.join(","), "-ac", "1", "-c:a", "pcm_s16le", "-y", out,
  ];
}

/** Everything one run needs, gathered once. */
interface Job {
  ctx: PluginContext;
  media: TranscribeMedia;
  opts: TranscribeOptions;
  signal: AbortSignal | undefined;
  info: { duration: number; startTime?: number; sampleRate?: number };
  /** Scratch folder shared by all runs with the same parameters: finished chunks (`chunk-NNNN.json`). */
  dir: string;
  /** Scratch folder of this run only (audio, whisper output, whisper's working directory). */
  runDir: string;
  model: string;
  /** whisper-cli to run; switches to the CPU build when the GPU build is missing or fails. */
  bin: string;
  /** `bin` is the GPU build. */
  gpu: boolean;
  /** Language the model or the settings fix ("en" for `.en` models), undefined for auto-detection. */
  fixedLanguage: string | undefined;
  threads: number;
  /** Language detected so far (auto mode; one language per file is assumed). */
  detected: string | undefined;
}

/** Throws when the run was cancelled. */
function throwIfAborted(job: Job): void {
  if (job.signal?.aborted === true) throw job.ctx.aive.error("PROCESS_ABORTED", "Transcription was cancelled.", "Run the command again; finished chunks are kept and reused.");
}

/** One whisper input on disk (a window of speech pieces); names are relative to the run folder. */
interface Input {
  window: Window;
  /** File name, e.g. `c0000w0003.wav`; whisper writes `<name without .wav>.json`. */
  wav: string;
}

/** What one whisper-cli process gave back. */
interface WhisperResult {
  runs: ParsedRun[];
  /** Language whisper detected with `-l auto` and how sure it was (only when it printed it). */
  detected?: { language: string; p: number };
}

/**
 * Runs whisper-cli once on `inputs` (so the model loads once), in the run folder with relative file names (short
 * command line, no trouble with non-ASCII folders on Windows). `onProgress` gets the number of inputs started and the
 * fraction (0..1) of the latest one.
 */
async function runWhisper(job: Job, inputs: Input[], language: string, onProgress: (started: number, current: number) => void): Promise<WhisperResult> {
  const { aive } = job.ctx;
  const args = ["-m", job.model, "-ojf", "-l", language, "-t", String(job.threads), "-pp", ...inputs.flatMap((i) => ["-f", i.wav, "-of", i.wav.replace(/\.wav$/, "")])];
  let detected: WhisperResult["detected"];
  const run = (bin: string) => {
    let started = 0;
    return aive.process.run(bin, args, {
      cwd: job.runDir,
      ...(job.signal === undefined ? {} : { signal: job.signal }),
      onStderrLine: (line) => {
        if (/^main: processing '/.test(line)) started++;
        const m = /progress\s*=\s*(\d+)%/.exec(line);
        if (m) onProgress(started, Number(m[1]) / 100);
        const d = /auto-detected language:\s*(\S+)\s*\(p\s*=\s*([\d.]+)\)/.exec(line);
        if (d) detected = { language: d[1] as string, p: Number(d[2]) };
      },
    });
  };
  const useCpu = (why: string): void => {
    aive.log(`${why}; using CPU`);
    job.gpu = false;
    job.bin = aive.tool("whisper-cli");
  };
  let result;
  try {
    result = await run(job.bin);
    if (job.gpu && result.code !== 0) {
      useCpu(`GPU build failed (${result.code === null ? `signal ${result.signal ?? "?"}` : `exit ${result.code}`})`);
      result = await run(job.bin);
    }
  } catch (err) {
    if (!job.gpu || (err as { code?: string }).code !== "TOOL_NOT_FOUND") throw err;
    useCpu("GPU build not installed (run scripts/dev-setup.sh with AIVE_WHISPER_METAL=1)");
    result = await run(job.bin);
  }
  if (result.code !== 0) {
    throw aive.error("WHISPER_FAILED", `whisper-cli failed${result.code === null ? "" : ` (exit ${result.code})`} on ${inputs.length} audio window(s).`,
      "Check the model file and the last lines in details.stderrTail; `aive doctor` checks the installation.", { stderrTail: result.stderrTail });
  }
  const runs = await Promise.all(inputs.map(async (i) => parseWhisperJson(await readFile(path.join(job.runDir, i.wav.replace(/\.wav$/, ".json")), "latin1"))));
  return { runs, ...(detected === undefined ? {} : { detected }) };
}

/** Words of one window in chunk time, whisper segments split wherever two pieces meet. */
function windowWords(input: Input, run: ParsedRun, segBase: number): RawWord[] {
  const out: RawWord[] = [];
  run.segments.forEach(([a, b], si) => {
    for (let n = a; n < b; n++) {
      const w = run.words[n] as TranscriptWord;
      const m = mapWindowWord(input.window.entries, w.t0, w.t1);
      out.push({ w: w.w, t0: m.t0, t1: m.t1, p: w.p, seg: (segBase + si) * 1000 + m.entry });
    }
  });
  return out;
}

/** Transcribes (or reuses the saved result of) chunk `index`. `onProgress` gets 0..1 of the chunk. */
async function doChunk(job: Job, index: number, plan: ChunkPlan, onProgress: (f: number) => void): Promise<ChunkData> {
  const { aive } = job.ctx;
  const done = path.join(job.dir, `chunk-${pad(index)}.json`);
  try {
    const saved = JSON.parse(await readFile(done, "utf8")) as ChunkData;
    if (saved.format === CHUNK_FORMAT && saved.index === index && Array.isArray(saved.words)) return saved;
  } catch {
    // not there or damaged: redo
  }
  const wav = path.join(job.runDir, `c${pad(index)}.wav`);
  await aive.ffmpeg.run(extractArgs(job.media.file, job.info, plan, wav), job.signal === undefined ? {} : { signal: job.signal });
  const pcm = parseWav(await readFile(wav));
  await rm(wav, { force: true });
  const levels = frameLevels(pcm);
  const silence = chunkSilence(levels);
  const windows = buildWindows(speechRanges(silence.split));
  const data: ChunkData = { format: CHUNK_FORMAT, index, language: null, words: [], segments: [] };
  if (windows.length > 0) {
    throwIfAborted(job);
    const inputs: Input[] = [];
    for (const [k, window] of windows.entries()) {
      const name = `c${pad(index)}w${pad(k)}.wav`;
      await aive.fs.writeAtomic(path.join(job.runDir, name), encodeWav(composeWindow(pcm, window)));
      inputs.push({ window, wav: name });
    }
    const total = windows.reduce((n, w) => n + w.seconds, 0);
    let top = 0; // progress never goes back (a failed language try restarts the count)
    // whisper-cli reports progress per file: `started` files begun so far, `current` (0..1) of the latest.
    const progress = (offset: number, of: Input[]) => (started: number, current: number): void => {
      const idx = Math.max(0, started - 1);
      const before = of.slice(0, idx).reduce((n, i) => n + i.window.seconds, 0);
      top = Math.max(top, (offset + before + current * (of[idx]?.window.seconds ?? 0)) / total);
      onProgress(top);
    };
    const results = new Map<Input, ParsedRun>();
    let offset = 0;
    if (job.fixedLanguage === undefined && job.detected === undefined) {
      // Auto language (one language per file is assumed): the longest windows (at most 3) try to tell; the first one
      // that is sure (p >= 0.5) and has words wins, the others follow its language. If none is sure, the surest does.
      const tries = [...inputs].sort((x, y) => y.window.seconds - x.window.seconds).slice(0, MAX_DETECT_TRIES);
      let best: { language: string; p: number } | undefined;
      for (const lead of tries) {
        const r = await runWhisper(job, [lead], "auto", progress(0, [lead]));
        const run = r.runs[0] as ParsedRun;
        const found = { language: r.detected?.language ?? run.language, p: r.detected?.p ?? 1 };
        if (best === undefined || found.p > best.p) best = found;
        if (run.words.length > 0 && found.p >= DETECT_MIN_P) {
          best = found;
          results.set(lead, run);
          offset = lead.window.seconds;
          break;
        }
      }
      job.detected = (best as { language: string }).language;
    }
    const rest = inputs.filter((i) => !results.has(i));
    const language = job.fixedLanguage ?? (job.detected as string);
    if (rest.length > 0) {
      const r = await runWhisper(job, rest, language, progress(offset, rest));
      rest.forEach((i, k) => results.set(i, r.runs[k] as ParsedRun));
    }
    data.language = language;
    const raw: RawWord[] = inputs.flatMap((input, k) => windowWords(input, results.get(input) as ParsedRun, k));
    let placed = placeWords(raw, silence.word);
    if (raw.length >= MIN_WORDS_FOR_FALLBACK && placed.changed / raw.length > MAX_CHANGED_SHARE) placed = placeWords(raw, new Uint8Array(0)); // the silence map does not fit: keep whisper's times
    let seg: number | undefined;
    for (const w of placed.words) {
      if (w.seg !== seg) {
        data.segments.push([data.words.length, data.words.length]);
        seg = w.seg;
      }
      data.words.push({ w: w.w, t0: ms(plan.from + w.t0), t1: ms(plan.from + w.t1), p: w.p });
      (data.segments[data.segments.length - 1] as [number, number])[1] = data.words.length;
    }
  }
  await aive.fs.writeAtomic(done, JSON.stringify(data));
  return data;
}

/** Removes scratch folders of other parameter sets of this media (`<fingerprint>-<hash>`), and our own. */
async function cleanScratch(root: string, prefix: string): Promise<void> {
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  await Promise.all(names.filter((n) => n.startsWith(prefix)).map((n) => rm(path.join(root, n), { recursive: true, force: true })));
}

/**
 * Word-timestamped transcript of `media`, from the analysis store when it holds one for the same media and
 * parameters, otherwise computed (resumable and abortable) and stored.
 *
 * Notes. The stored parameters are `{ model, language, chunkSeconds, alg }`: `chunkSeconds` is part of the key because
 * silence thresholds are worked out per chunk, so results differ slightly with it, and `alg` is bumped when the
 * algorithm changes. One language per file is assumed ("auto" detects it once). For languages written without spaces
 * (Chinese, Japanese, Thai, …) whisper's tokens are not words, so "words" are then sentence-level runs of text and
 * word timestamps are only as fine as those.
 * @throws AiveError MODEL_NOT_FOUND (model file missing), TOOL_NOT_FOUND (whisper-cli/ffmpeg missing), WHISPER_FAILED,
 *   PROCESS_ABORTED (cancelled; finished chunks stay for the next run), TRANSCRIBE_BAD_PARAMS.
 */
export async function transcribe(ctx: PluginContext, media: TranscribeMedia, opts: TranscribeOptions): Promise<Transcript> {
  const { aive } = ctx;
  const info = media.ref.info;
  if (info === undefined) throw aive.error("MEDIA_NOT_IMPORTED", `Media ${media.id} has no probe information.`, "Import the file with `aive import` first.");
  let modelFile: string;
  try {
    modelFile = aive.whisperModelPath(opts.model); // also the name check: plain lower-case names only
  } catch {
    throw aive.error("TRANSCRIBE_BAD_PARAMS", `"${opts.model}" is not a valid whisper model name.`, "Use a name like tiny.en, base or small.");
  }
  if (!(opts.chunkSeconds >= MIN_CHUNK_SECONDS)) throw aive.error("TRANSCRIBE_BAD_PARAMS", `chunkSeconds must be at least ${MIN_CHUNK_SECONDS} (got ${opts.chunkSeconds}).`, "Set transcript.chunkSeconds to 60 or more.");
  const key = { fingerprint: info.fingerprint, params: { model: opts.model, language: opts.language, chunkSeconds: opts.chunkSeconds, alg: ALGORITHM } };

  const cached = await aive.analysis.readAnalysis<Transcript>(media.projectDir, media.id, "transcript", key);
  if (cached !== null) return cached;
  const store = async (t: Transcript): Promise<Transcript> => {
    await aive.analysis.writeAnalysis(media.projectDir, media.id, "transcript", t, { ...key, producer: `vision-transcript@${PLUGIN_VERSION}` });
    return t;
  };
  if (!info.hasAudio || info.duration <= 0) return store(emptyTranscript(opts.model, "none"));

  if (!existsSync(modelFile)) {
    throw aive.error("MODEL_NOT_FOUND", `Whisper model "${opts.model}" is not installed (looked for ${modelFile}).`,
      `Install it with \`node scripts/fetch-models.mjs --models ${opts.model}\` (\`aive doctor\` checks what is installed), or pick another model with transcript.model.`, { model: opts.model, path: modelFile });
  }

  const signal = opts.signal ?? ctx.signal;
  const scratchRoot = path.join(await aive.paths.pluginDir(media.projectDir, "vision-transcript"), "transcribe");
  const prefix = `${info.fingerprint.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}-`;
  const dir = path.join(scratchRoot, `${prefix}${paramsHash(opts)}`);
  const runDir = path.join(dir, `run-${process.pid}-${randomBytes(3).toString("hex")}`);
  const job: Job = {
    ctx, media, opts, signal, info, dir, runDir, model: modelFile, bin: "", detected: undefined,
    gpu: ctx.setting("transcript.gpu") === true,
    fixedLanguage: opts.model.endsWith(".en") ? "en" : opts.language !== "auto" ? opts.language : undefined,
    threads: opts.threads ?? Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2))),
  };
  await mkdir(runDir, { recursive: true });
  job.bin = aive.tool(job.gpu ? GPU_TOOL : "whisper-cli");
  const plans = planChunks(info.duration, opts.chunkSeconds);
  const chunks: ChunkData[] = [];
  const label = `transcribe ${media.id}`;
  let doneSeconds = 0;
  aive.progress(label, 0);
  try {
    for (const [i, plan] of plans.entries()) {
      throwIfAborted(job);
      const own = Math.min(plan.own1, info.duration) - plan.own0;
      const chunk = await doChunk(job, i, plan, (f) => aive.progress(label, (doneSeconds + f * own) / info.duration));
      if (job.detected === undefined && job.fixedLanguage === undefined && chunk.language !== null) job.detected = chunk.language;
      chunks.push(chunk);
      doneSeconds += own;
      aive.progress(label, doneSeconds / info.duration);
    }
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }

  const merged = mergeChunks(chunks, plans, info.duration);
  // A language "detected" in noise without a single word means nothing: report "none".
  const language = job.fixedLanguage ?? (merged.words.length > 0 ? job.detected : undefined) ?? "none";
  const transcript = await store({ language, model: opts.model, ...merged });
  await cleanScratch(scratchRoot, prefix);
  return transcript;
}
