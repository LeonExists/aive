/**
 * The render pipeline (SPEC.md §3.3): timeline → video segments (compositor frames piped into the
 * encoder) + mixed audio → one MP4 (H.264/H.265 + AAC). Every intermediate is cached by content key in
 * `.aive/render-cache`, so a second render, a render after an interruption, or a range render reuses
 * whatever did not change. Deterministic: same project + same inputs = same frames.
 *
 * Cache contents after a successful render: the video segments (`v-<key>.mp4`) and the final AAC
 * track (`aac-<key>.m4a`). The per-segment audio PCM (`a-<key>.f32`, 384 KB/s) is deleted then, so a
 * 3-hour render does not leave 4 GB behind; it only serves to resume an interrupted render.
 */
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AiveError, isAiveError } from "../core/errors.ts";
import { resolveMediaPath } from "../core/media-path.ts";
import { projectPaths } from "../core/paths.ts";
import { canonicalFps, frameCount, formatTime, timelineDuration } from "../core/timeline.ts";
import type { Project } from "../core/types.ts";
import { parseHexColor } from "../compositor/composite.ts";
import { limiter } from "../compositor/frames.ts";
import { runFfmpeg } from "../engine/ffmpeg.ts";
import { detectEncoders, pickEncoder, type EncodeQuality, type EncoderInfo, type EncoderKind } from "../engine/encoders.ts";
import { audioKeyInput, BYTES_PER_SAMPLE, encodeAac, planAudio, renderAudioSegment, segmentSamples, type AudioPart, type AudioPiece } from "./audio.ts";
import {
  contentKey, ffmpegIdentity, fileSize, publishFile, recentEncoderFailures, recordEncoderFailure, removeStaleTemps, RENDER_VERSION, replaceFile, RM_OPTS, tempPath,
} from "./cache.ts";
import { prepareMedia } from "./media.ts";
import {
  concatList, EncodeError, encodeSegment, planSpans, segmentLength, splitSegments, videoKeyInput, type FrameRange, type SpanJob, type VideoSettings,
} from "./segments.ts";

/** Default segment length in seconds (setting `render.segmentSeconds`). */
export const DEFAULT_SEGMENT_SECONDS = 30;
/** Audio segments mixed at the same time (each is one short ffmpeg run). */
const AUDIO_CONCURRENCY = 4;
/** Share of the progress bar per phase. */
const WEIGHT = { video: 0.9, audio: 0.07 } as const;

/** A progress report. `fraction` is the overall progress of the whole render, 0..1, never decreasing within one encoder attempt. */
export interface RenderProgress {
  phase: "video" | "audio" | "mux";
  fraction: number;
  /** 1-based segment being worked on, and the number of segments. */
  segment?: number;
  segments?: number;
}

/** Options for {@link renderProject}. Defaults match the settings' defaults. */
export interface RenderOptions {
  /** Timeline range [a, b) in seconds; both ends snap to frames like clip edges. Default: the whole timeline. */
  range?: [number, number];
  /** Output file. Default `renders/<project folder name>.mp4`. */
  out?: string;
  encoder?: "auto" | EncoderKind;
  codec?: "h264" | "h265";
  quality?: EncodeQuality;
  /** Segment length in seconds (default 30): the unit of caching and resuming. */
  segmentSeconds?: number;
  /** Encoder threads, 0 = automatic. */
  threads?: number;
  onProgress?(p: RenderProgress): void;
  /** Aborting kills every reader and encoder, removes temp files and rejects with RENDER_ABORTED. */
  signal?: AbortSignal;
  /** Test seam for encoder detection (default {@link detectEncoders}). */
  detectEncoders?: () => Promise<EncoderInfo[]>;
  /** Test seam for encoding one segment (default {@link encodeSegment}). */
  encodeSegment?: typeof encodeSegment;
}

/** What a render produced. */
export interface RenderResult {
  output: string;
  /** Duration in seconds: `frames / fps`. */
  duration: number;
  frames: number;
  /** ffmpeg name of the encoder that encoded the video, e.g. `h264_videotoolbox`. */
  encoder: string;
  /** Video segments: how many make up the output, and how many came from the cache. */
  segments: { total: number; reused: number };
  /** Audio segments: total, and how many needed no mixing (from the cache, or silent). */
  audio: { segments: number; reused: number };
  /** Set when (with encoder `auto`) the hardware encoder failed and the CPU encoder rendered the video instead. */
  encoderFallback?: { from: string; to: string; reason: string };
}

/** The output frames [first, end) to render: the whole timeline, or `range` snapped to frames. */
export function renderRange(project: Project, range?: [number, number]): FrameRange {
  const { fps } = project.output;
  const duration = timelineDuration(project);
  const total = frameCount(duration, fps);
  if (total === 0) {
    throw new AiveError("RENDER_EMPTY", "The timeline is empty: there is nothing to render.", "Add clips to a video or audio track, then render again.");
  }
  if (!range) return { first: 0, end: total };
  const [a, b] = range;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || !(a < b)) {
    throw new AiveError("RANGE_INVALID", `Render range ${a}-${b} is invalid.`, "Give a range start-end in seconds with start before end, e.g. 10-20.", { range });
  }
  const first = frameCount(a, fps);
  const end = Math.min(total, frameCount(b, fps));
  if (first >= end) {
    throw new AiveError("RANGE_INVALID", `Render range ${formatTime(a)}-${formatTime(b)} holds no frame of the timeline (0:00.000-${formatTime(duration)}).`,
      "Pick a range inside the timeline that is at least one frame long.", { range, duration });
  }
  return { first, end };
}

/** Checks the output settings the encoder depends on. */
function checkOutput(project: Project): void {
  const { width, height } = project.output;
  for (const [name, v] of [["width", width], ["height", height]] as const) {
    if (!Number.isInteger(v) || v < 16 || v % 2 !== 0) {
      throw new AiveError("OUTPUT_INVALID", `Output ${name} ${v} cannot be encoded: it must be an even whole number of at least 16.`,
        `Set output.${name} to an even number, e.g. ${Math.max(16, Math.round(v / 2) * 2)}.`, { [name]: v });
    }
  }
  canonicalFps(project.output.fps); // throws FPS_INVALID
}

/** The error a cancelled render rejects with. */
const abortedError = (): AiveError =>
  new AiveError("RENDER_ABORTED", "Rendering was cancelled.", "Run the render again: finished segments are reused.");

/** File systems that compare names case-insensitively by default. */
const foldCase = process.platform === "win32" || process.platform === "darwin";

/** Real path of `p` (following links); for a file that does not exist yet, its folder's real path plus its name. */
async function realOf(p: string): Promise<string> {
  const abs = path.resolve(p);
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    try {
      real = path.join(await realpath(path.dirname(abs)), path.basename(abs));
    } catch {
      real = abs;
    }
  }
  return foldCase ? real.toLowerCase() : real;
}

/**
 * Refuses an output path that would overwrite the project's own files: any media file (source,
 * normalized copy, proxy), `project.aive.json`, or anything inside `.aive/`.
 * @throws AiveError OUTPUT_INVALID.
 */
export async function checkOutputPath(projectDir: string, project: Project, output: string): Promise<void> {
  const target = await realOf(output);
  const refuse = (what: string): never => {
    throw new AiveError("OUTPUT_INVALID", `The output file ${output} would overwrite ${what}.`,
      "Choose another output file, e.g. `--out renders/edit.mp4`.", { output });
  };
  const paths = projectPaths(projectDir);
  if (target === (await realOf(paths.file))) refuse("the project file");
  const dot = await realOf(paths.dot);
  if (target === dot || target.startsWith(dot + path.sep)) refuse("aive's working files in .aive/");
  for (const [id, ref] of Object.entries(project.media)) {
    for (const [kind, stored] of [["source", ref.path], ["normalized copy", ref.normalized], ["proxy", ref.proxy]] as const) {
      if (stored === undefined) continue;
      let file: string;
      try {
        file = resolveMediaPath(projectDir, { path: stored }, "source");
      } catch {
        continue; // missing: nothing to overwrite
      }
      if (target === (await realOf(file))) refuse(`the ${kind} of media "${id}"`);
    }
  }
}

/** Runs `fn` on every item with at most `n` at a time; on the first failure the rest are aborted, then it rethrows. */
async function allLimited<T>(items: T[], n: number, signal: AbortSignal | undefined, fn: (item: T, index: number, signal: AbortSignal) => Promise<void>): Promise<void> {
  const ctl = new AbortController();
  const onAbort = (): void => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) ctl.abort();
  const limit = limiter(n);
  let failure: { err: unknown } | undefined;
  try {
    await Promise.allSettled(items.map((item, i) => limit(async () => {
      if (ctl.signal.aborted) return;
      try {
        await fn(item, i, ctl.signal);
      } catch (err) {
        failure ??= { err };
        ctl.abort();
      }
    })));
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (failure) throw failure.err;
  if (ctl.signal.aborted) throw abortedError();
}

/**
 * Renders the project (or `opts.range` of it) to an MP4: H.264 (or H.265) video from the auto-detected
 * encoder with CPU fallback, AAC 48 kHz stereo audio, `+faststart`. Segments, audio and the final
 * AAC track are cached by content key and reused, so an interrupted render resumes where it stopped.
 * The output is written to a temp file next to `out` and renamed when complete.
 *
 * Encoder fallback: only with encoder `auto`. When the hardware encoder fails on any segment, the
 * whole video pass restarts on the CPU encoder (no mixed-encoder segments) and the failure is
 * remembered for 7 days, so later `auto` renders start with the CPU encoder. An explicitly chosen
 * encoder that fails rejects with ENCODE_FAILED.
 * @throws AiveError RENDER_EMPTY, RANGE_INVALID, OUTPUT_INVALID, OUTPUT_LOCKED, ENCODER_UNAVAILABLE,
 *   ENCODE_FAILED, RENDER_ABORTED, MEDIA_UNKNOWN / MEDIA_MISSING / MEDIA_CHANGED, TRANSFORM_INVALID,
 *   and reader/ffmpeg errors.
 */
export async function renderProject(projectDir: string, project: Project, opts: RenderOptions = {}): Promise<RenderResult> {
  try {
    return await render(projectDir, project, opts);
  } catch (err) {
    if (opts.signal?.aborted) throw abortedError();
    throw err;
  }
}

async function render(projectDir: string, original: Project, opts: RenderOptions): Promise<RenderResult> {
  checkOutput(original);
  const { signal } = opts;
  const check = (): void => {
    if (signal?.aborted) throw abortedError();
  };
  const report = (p: RenderProgress): void => opts.onProgress?.({ ...p, fraction: Math.min(1, Math.max(0, p.fraction)) });

  const paths = projectPaths(projectDir);
  const cacheDir = paths.renderCache;
  const output = path.resolve(opts.out ?? path.join(paths.renders, `${path.basename(path.resolve(projectDir))}.mp4`));
  await checkOutputPath(projectDir, original, output);
  const { project, media } = await prepareMedia(projectDir, original);
  const range = renderRange(project, opts.range);
  const { width, height, fps } = project.output;
  const fpsValue = canonicalFps(fps).value;
  const ranges = splitSegments(range, segmentLength(opts.segmentSeconds ?? DEFAULT_SEGMENT_SECONDS, fpsValue));
  const total = range.end - range.first;

  await mkdir(cacheDir, { recursive: true });
  await mkdir(path.dirname(output), { recursive: true });
  await removeStaleTemps(cacheDir);
  await removeStaleTemps(paths.renders);
  if (path.dirname(output) !== paths.renders) await removeStaleTemps(path.dirname(output), path.basename(output));
  check();

  const base = { version: RENDER_VERSION, ffmpeg: await ffmpegIdentity() };
  const codec = opts.codec ?? "h264";
  const auto = (opts.encoder ?? "auto") === "auto";
  const rawDetect = opts.detectEncoders ?? detectEncoders;
  const failedBefore = auto ? await recentEncoderFailures(base.ffmpeg) : new Set<string>();
  const detect = async (): Promise<EncoderInfo[]> => (await rawDetect()).filter((e) => !(e.hardware && failedBefore.has(e.name)));
  const picked = await pickEncoder(opts.encoder ?? "auto", codec, detect);
  const plans: SpanJob[][] = [];
  const audioPlans: AudioPiece[][] = [];
  for (const r of ranges) {
    plans.push(await planSpans(project, r, media));
    audioPlans.push(await planAudio(project, r, media));
  }
  check();

  // ---- video
  const encode = opts.encodeSegment ?? encodeSegment;
  const settingsFor = (encoder: EncoderInfo): VideoSettings => ({
    width, height, fps, background: parseHexColor(project.output.background ?? "#000000"),
    encoder, quality: opts.quality ?? "high", threads: Math.max(0, Math.floor(opts.threads ?? 0)),
  });
  /** Encodes the segments not in the cache; `{ failed }` when a hardware encoder failed under `auto`. */
  const runVideo = async (encoder: EncoderInfo): Promise<{ files: string[]; reused: number } | { failed: EncodeError }> => {
    const settings = settingsFor(encoder);
    const files = ranges.map((r, i) => path.join(cacheDir, `v-${contentKey(videoKeyInput(base, settings, r, plans[i]!))}.mp4`));
    let reused = 0;
    let done = 0;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]!;
      const n = r.end - r.first;
      const progress = { phase: "video" as const, segment: i + 1, segments: ranges.length };
      report({ ...progress, fraction: (WEIGHT.video * done) / total });
      if ((await fileSize(files[i]!) ?? 0) > 0) {
        reused++;
        done += n;
        continue;
      }
      const tmp = tempPath(files[i]!);
      let inSegment = 0;
      try {
        await encode(plans[i]!, settings, tmp, {
          signal,
          onFrame: () => {
            if (++inSegment % 15 === 0) report({ ...progress, fraction: (WEIGHT.video * (done + inSegment)) / total });
          },
        });
        await publishFile(tmp, files[i]!);
      } catch (err) {
        if (err instanceof EncodeError && auto && encoder.hardware && !signal?.aborted) return { failed: err };
        throw err;
      } finally {
        await rm(tmp, RM_OPTS);
      }
      done += n;
    }
    report({ phase: "video", fraction: WEIGHT.video, segment: ranges.length, segments: ranges.length });
    return { files, reused };
  };

  let encoder = picked;
  let encoderFallback: RenderResult["encoderFallback"];
  let video = await runVideo(encoder);
  if ("failed" in video) {
    await recordEncoderFailure(encoder.name, base.ffmpeg);
    const cpu = await pickEncoder("cpu", codec, rawDetect).catch(() => undefined);
    if (!cpu) throw video.failed;
    encoderFallback = { from: encoder.name, to: cpu.name, reason: video.failed.message };
    encoder = cpu;
    video = await runVideo(cpu);
    if ("failed" in video) throw video.failed;
  }
  check();

  // ---- audio
  const audioKeys = ranges.map((r, i) => (audioPlans[i]!.length === 0 ? `silence:${segmentSamples(r, fps)}` : contentKey(audioKeyInput(base, segmentSamples(r, fps), audioPlans[i]!))));
  const aac = path.join(cacheDir, `aac-${contentKey({ ...base, kind: "aac", parts: audioKeys })}.m4a`);
  let audioReused = ranges.length;
  let parts: AudioPart[] = [];
  for (let attempt = 1; ((await fileSize(aac)) ?? 0) === 0; attempt++) {
    const mixed = await mixAudio(ranges, audioPlans, audioKeys, fps, cacheDir, signal, (done) =>
      report({ phase: "audio", fraction: WEIGHT.video + (WEIGHT.audio * done) / ranges.length, segments: ranges.length }));
    parts = mixed.parts;
    if (attempt === 1) audioReused = mixed.reused;
    const tmp = tempPath(aac);
    try {
      await encodeAac(parts, tmp, signal);
      await publishFile(tmp, aac);
    } catch (err) {
      // a cached PCM part vanished (another render of this project finished and cleaned up): mix it again
      if (attempt < 3 && isAiveError(err) && err.code === "AUDIO_CACHE_UNREADABLE" && !signal?.aborted) continue;
      throw err;
    } finally {
      await rm(tmp, RM_OPTS);
    }
  }
  check();

  // ---- mux
  report({ phase: "mux", fraction: WEIGHT.video + WEIGHT.audio });
  const list = tempPath(path.join(cacheDir, "concat.txt"));
  const tmpOut = tempPath(output);
  try {
    await writeFile(list, concatList(ranges, fps, video.files.map((f) => path.basename(f))));
    await runFfmpeg([
      "-loglevel", "error", "-nostats",
      "-f", "concat", "-safe", "0", "-i", list, "-i", aac,
      "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", ...(encoder.codec === "h265" ? ["-tag:v", "hvc1"] : []),
      "-map_metadata", "-1", "-movflags", "+faststart", "-f", "mp4", "-y", tmpOut,
    ], { signal });
    try {
      await replaceFile(tmpOut, output);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (["EPERM", "EBUSY", "EACCES"].includes(code)) {
        throw new AiveError("OUTPUT_LOCKED", `Cannot replace ${output}: another program has it open.`,
          "Close any player or editor that has the file open, then render again (finished segments are reused).", { output, code });
      }
      throw err;
    }
  } finally {
    await rm(list, RM_OPTS);
    await rm(tmpOut, RM_OPTS);
  }
  // the AAC track is cached now: the per-segment PCM is no longer needed
  await Promise.all(parts.map((p) => ("file" in p ? rm(p.file, RM_OPTS).catch(() => undefined) : undefined)));
  report({ phase: "mux", fraction: 1 });

  return {
    output, duration: total / fpsValue, frames: total, encoder: encoder.name,
    segments: { total: ranges.length, reused: video.reused },
    audio: { segments: ranges.length, reused: audioReused },
    ...(encoderFallback ? { encoderFallback } : {}),
  };
}

/** Mixes the audio segments missing from the cache (4 at a time); silent segments need no file. */
async function mixAudio(
  ranges: FrameRange[], plans: AudioPiece[][], keys: string[], fps: number, cacheDir: string,
  signal: AbortSignal | undefined, onDone: (done: number) => void,
): Promise<{ parts: AudioPart[]; reused: number }> {
  const parts: AudioPart[] = new Array<AudioPart>(ranges.length);
  let reused = 0;
  let done = 0;
  await allLimited(ranges, AUDIO_CONCURRENCY, signal, async (r, i, sig) => {
    const samples = segmentSamples(r, fps);
    const pieces = plans[i]!;
    if (pieces.length === 0) {
      parts[i] = { silence: samples };
      reused++;
    } else {
      const file = path.join(cacheDir, `a-${keys[i]}.f32`);
      parts[i] = { file, samples };
      if (await fileSize(file) === samples * BYTES_PER_SAMPLE) reused++;
      else {
        const tmp = tempPath(file);
        try {
          await renderAudioSegment(pieces, samples, tmp, sig);
          const size = await fileSize(tmp);
          if (size !== samples * BYTES_PER_SAMPLE) {
            throw new AiveError("AUDIO_FAILED", `Audio mixing produced ${size ?? 0} bytes instead of ${samples * BYTES_PER_SAMPLE}.`,
              "This is a bug in aive; please report it with the project file.", { samples, size });
          }
          await publishFile(tmp, file);
        } finally {
          await rm(tmp, RM_OPTS);
        }
      }
    }
    onDone(++done);
  });
  return { parts, reused };
}
