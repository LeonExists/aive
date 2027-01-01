/**
 * Frame rendering: what the edited result looks like at given frames or times. This is the
 * backend of `aive frames` (Claude's way to check its own work) and the reference the render
 * pipeline's output must match. Deterministic: same project + same inputs = same pixels.
 */
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { AiveError } from "../core/errors.ts";
import { limiter, type Limiter } from "../core/limiter.ts";
import { resolveMediaPath } from "../core/media-path.ts";
import { projectPaths } from "../core/paths.ts";
import { activeAtFrame, clipFrames, formatTime, frameAt } from "../core/timeline.ts";
import type { MediaInfo, Project } from "../core/types.ts";
import { videoDecoderFor } from "../engine/decoders.ts";
import { probeStreams } from "../engine/probe.ts";
import { writeFileAtomic } from "../core/fsutil.ts";
import { composite, parseHexColor, type CompositeLayer } from "./composite.ts";
import { planLayer, type Size } from "./geometry.ts";
import { downscale, encodePngAsync } from "./png.ts";
import { readFrameAt, type VideoSource } from "./reader.ts";

/** Default number of ffmpeg processes {@link renderFrames} runs at the same time. */
const DEFAULT_CONCURRENCY = 4;

/**
 * Times `a, a + 1/rate, a + 2/rate, ...` below `b` (for `a-b@rate` ranges), rounded to microseconds.
 * The count is checked against `max` before anything is allocated.
 * @throws AiveError RANGE_INVALID for a rate that is not a positive number, TOO_MANY_FRAMES above `max`.
 */
export function sampleRange(a: number, b: number, rate: number, max = Infinity): number[] {
  if (!(rate > 0) || !Number.isFinite(rate)) {
    throw new AiveError("RANGE_INVALID", `Sampling rate must be greater than 0, got ${rate}.`, "Write ranges as start-end@rate, e.g. 0-10@2 for two pictures per second.", { rate });
  }
  const count = Math.max(0, Math.ceil((b - a) * rate - 1e-9));
  if (!Number.isFinite(count) || count > max) {
    throw new AiveError("TOO_MANY_FRAMES", `That would render ${count} frames; the limit is ${max} per call.`, "Lower the rate or shorten the range, or make several calls.", { requested: count, max });
  }
  return Array.from({ length: count }, (_, k) => Math.round((a + k / rate) * 1e6) / 1e6);
}

/** What the compositor needs to know about a media file's video stream. */
export interface PictureSource extends Omit<VideoSource, "path"> {
  /** Display size (square pixels, after rotation). */
  size: Size;
  /** The picture has an alpha channel: blend it instead of treating it as opaque. */
  hasAlpha: boolean;
}

/** Probed sources by file, so one run probes each file once. */
const probeCache = new Map<string, Promise<PictureSource>>();

/** The picture fields of probed media info; undefined when any is missing (older imports, or no usable start time). */
function fromInfo(info: MediaInfo | undefined): Omit<PictureSource, "decoder"> | undefined {
  if (!info || info.width === undefined || info.height === undefined || info.videoStream === undefined || info.startTime === undefined || info.colorMatrix === undefined) return undefined;
  return {
    size: { width: info.width, height: info.height }, stream: info.videoStream, startTime: info.startTime, colorMatrix: info.colorMatrix,
    hasAlpha: info.hasAlpha === true, ...(info.fps !== undefined ? { sourceFps: info.fps } : {}),
  };
}

/** Adds the decoder the stream needs (libvpx for VP8/VP9 alpha). */
async function withDecoder(src: Omit<PictureSource, "decoder">, info: MediaInfo, file: string): Promise<PictureSource> {
  const decoder = await videoDecoderFor(info, file);
  return decoder ? { ...src, decoder } : src;
}

/**
 * Video stream facts for a media file: from the project's probed info when it is complete, else by
 * probing the file (cached by path, size and modification time).
 * @throws AiveError MEDIA_UNREADABLE when the file has no video picture, FRAME_SEEK_FAILED when it has
 *   no usable start time (re-import normalises it), MEDIA_UNSUPPORTED when the needed decoder is missing.
 */
export async function pictureSource(project: Project, mediaId: string, file: string): Promise<PictureSource> {
  const info = project.media[mediaId]?.info;
  const known = fromInfo(info);
  if (known) return withDecoder(known, info!, file);
  const { mtimeMs, size } = await stat(file);
  const key = `${file}|${mtimeMs}|${size}`;
  let pending = probeCache.get(key);
  if (!pending) {
    pending = probeStreams(file, { fingerprint: "" }).then(({ info: probed }) => {
      if (!probed.hasVideo || probed.width === undefined) throw new AiveError("MEDIA_UNREADABLE", `${file} has no video picture.`, "Use a video file for clips on video tracks.", { file });
      const src = fromInfo(probed);
      if (!src) {
        throw new AiveError("FRAME_SEEK_FAILED", `${file} has no usable start time; its frames cannot be timed exactly.`,
          "Re-import the file (`aive import`): files with missing or negative timestamps are normalised.", { file });
      }
      return withDecoder(src, probed, file);
    });
    probeCache.set(key, pending);
    pending.catch(() => probeCache.delete(key));
  }
  return pending;
}

/** Options for {@link renderFrame}. */
export interface RenderFrameOptions {
  /** Aborting stops the decoders; the call rejects with FFMPEG_ABORTED. */
  signal?: AbortSignal;
  /** Shared cap on concurrent ffmpeg processes (one per visible layer). Default: unlimited. */
  limit?: Limiter;
  /**
   * Render at this size instead of the project output size. All layer plans are computed for
   * this size, so ffmpeg scales each clip during decode rather than in JS — efficient for thumbnails.
   * Defaults to the project's output dimensions.
   */
  targetSize?: { width: number; height: number };
}

/**
 * Renders output frame `index` at `opts.targetSize` (default: the project's output size): all visible
 * video clips at that frame, transformed and layered bottom to top over the background.
 * Returns RGBA, alpha 255. Exactly the frame the renderer produces for `index` at the target size.
 * The buffer is **read-only**: it may be a decoder's own buffer (not copied).
 * @throws AiveError MEDIA_UNKNOWN (clip names a media id the project lacks), MEDIA_NOT_FOUND,
 *   TRANSFORM_INVALID, and the reader's errors (FFMPEG_FAILED, FRAME_UNAVAILABLE, FRAME_SEEK_FAILED, FFMPEG_ABORTED).
 */
export async function renderFrame(projectDir: string, project: Project, index: number, opts: RenderFrameOptions = {}): Promise<Buffer> {
  const { width: outW, height: outH, fps } = project.output;
  const renderW = opts.targetSize?.width ?? outW;
  const renderH = opts.targetSize?.height ?? outH;
  const out = { width: renderW, height: renderH };
  const background = parseHexColor(project.output.background ?? "#000000");
  const visible = activeAtFrame(project, index, fps).video;
  const run = opts.limit ?? (<T>(task: () => Promise<T>) => task());
  const layers = await Promise.all(
    visible.map(async (rc): Promise<CompositeLayer | null> => {
      const ref = project.media[rc.mediaId];
      if (!ref) {
        throw new AiveError("MEDIA_UNKNOWN", `Clip "${rc.clip.id}" uses media "${rc.mediaId}", which the project does not list.`,
          "Import the media (`aive import`) or fix the clip's media id.", { clip: rc.clip.id, media: rc.mediaId });
      }
      const file = resolveMediaPath(projectDir, ref, "source");
      const src = await pictureSource(project, rc.mediaId, file);
      const plan = planLayer(src.size, rc.clip.transform, out);
      if (!plan) return null;
      const k = index - clipFrames(rc, fps).first;
      const { size: _size, hasAlpha: _alpha, ...video } = src;
      const data = await run(() => readFrameAt({ ...video, path: file, origin: rc.srcIn, index: k, fps, plan }, { signal: opts.signal }));
      return { data, width: plan.width, height: plan.height, x: plan.x, y: plan.y, opacity: plan.opacity, opaque: !src.hasAlpha };
    }),
  );
  return composite(layers.filter((l): l is CompositeLayer => l !== null), { width: renderW, height: renderH, background });
}

/** Options for {@link renderFrames}. */
export interface RenderFramesOptions {
  /** Where to write the PNGs. Default: the project's `.aive/frames` folder. */
  outDir?: string;
  /** Shrink pictures to this width when smaller than the output width (aspect ratio kept). */
  width?: number;
  /** Most ffmpeg processes running at once (frames × layers). Default 4. */
  concurrency?: number;
  /** Aborting stops all decoders; the call rejects with FFMPEG_ABORTED. */
  signal?: AbortSignal;
}

/** One rendered picture. */
export interface RenderedFrame {
  /** The requested timeline time in seconds. */
  t: number;
  /** The output frame that shows at `t` (`frameAt(t, fps)`). */
  frame: number;
  /** The PNG file. */
  path: string;
}

/** PNG name for time `t` showing frame `frame`: `frame-<ms, 9 digits>-f<frame, 7 digits>.png` (no `:`, valid on Windows). */
export function frameFileName(t: number, frame: number): string {
  return `frame-${String(Math.round(t * 1000)).padStart(9, "0")}-f${String(frame).padStart(7, "0")}.png`;
}

/** PNG name for the source frame of media `mediaId` at source time `t`: `media-<id>-<ms, 9 digits>.png`. */
export function sourceFrameFileName(mediaId: string, t: number): string {
  return `media-${mediaId}-${String(Math.round(t * 1000)).padStart(9, "0")}.png`;
}

/** One picture of a batch: RGBA pixels and the file name to write them to. */
interface Picture {
  rgba: Buffer;
  width: number;
  height: number;
  name: string;
}

/**
 * Runs `one` for every time with at most `concurrency` ffmpeg processes at once, shrinks the picture to
 * `width` (when given and smaller) and writes it as PNG into `outDir`. Results are the file paths in input order.
 * On the first failure the other decoders are stopped, and once all have settled the call rejects with that failure.
 */
async function writePictures(
  times: number[],
  opts: { outDir: string; width?: number; concurrency?: number; signal?: AbortSignal },
  one: (t: number, run: { signal: AbortSignal; limit: Limiter }) => Promise<Picture>,
): Promise<string[]> {
  for (const t of times) {
    if (!Number.isFinite(t) || t < 0) {
      throw new AiveError("TIME_INVALID", `Cannot render a frame at time ${t}.`, "Use times of 0 seconds or more.", { t });
    }
  }
  const targetW = opts.width !== undefined && opts.width > 0 ? Math.floor(opts.width) : undefined;
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY));
  await mkdir(opts.outDir, { recursive: true });

  const stop = new AbortController();
  const onOuterAbort = (): void => stop.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (opts.signal?.aborted) stop.abort();
  const limit = limiter(concurrency);
  let failure: { err: unknown } | undefined;

  const results: string[] = new Array<string>(times.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < times.length && !stop.signal.aborted; i = next++) {
      try {
        const pic = await one(times[i]!, { signal: stop.signal, limit });
        let { rgba, width, height } = pic;
        if (targetW !== undefined) ({ data: rgba, width, height } = downscale(rgba, width, height, targetW));
        const file = path.join(opts.outDir, pic.name);
        await writeFileAtomic(file, await encodePngAsync(rgba, width, height));
        results[i] = file;
      } catch (err) {
        failure ??= { err };
        stop.abort();
        return;
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(concurrency, times.length) }, worker));
  } finally {
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
  if (failure) throw failure.err;
  if (stop.signal.aborted) throw new AiveError("FFMPEG_ABORTED", "Rendering frames was cancelled.", "Run the command again.");
  return results;
}

/**
 * Renders the frames showing at `times` (seconds) to PNG files (see {@link frameFileName}), results in
 * input order. At most `concurrency` ffmpeg processes run at once. On the first failure the other
 * decoders are stopped, and once all have settled the call rejects with that failure.
 * @throws AiveError TIME_INVALID for negative or non-finite times, plus everything {@link renderFrame} throws.
 */
export async function renderFrames(projectDir: string, project: Project, times: number[], opts: RenderFramesOptions = {}): Promise<RenderedFrame[]> {
  const { width, height, fps } = project.output;
  const files = await writePictures(times, { ...opts, outDir: opts.outDir ?? projectPaths(projectDir).frames }, async (t, run) => {
    const frame = frameAt(t, fps);
    return { rgba: await renderFrame(projectDir, project, frame, run), width, height, name: frameFileName(t, frame) };
  });
  return files.map((file, i) => ({ t: times[i]!, frame: frameAt(times[i]!, fps), path: file }));
}

/* -------------------------------------------------------------------------- */
/* Buffer-returning variants (no PNG writing; used by contact sheets)          */
/* -------------------------------------------------------------------------- */

/** Options shared by {@link renderFrameImages} and {@link renderSourceFrameImages}. */
export interface ImageFrameOptions {
  /** Shrink pictures to this width (aspect preserved). 0 or absent = full output size. */
  width?: number;
  /** Aborting stops all decoders; the call rejects with FFMPEG_ABORTED. */
  signal?: AbortSignal;
}

/** One decoded picture returned by {@link renderFrameImages} or {@link renderSourceFrameImages}. */
export interface ImageFrame {
  /** The requested time in seconds. */
  t: number;
  /** Output frame index (timeline mode only). */
  frame?: number;
  /** RGBA pixel data, ready to pass to a contact sheet renderer or png encoder. */
  image: { data: Buffer; width: number; height: number };
}

/**
 * Renders the frames showing at `times` (seconds) and returns them as in-memory RGBA buffers
 * (no PNG files written). Reuses the same rendering path as {@link renderFrames}.
 *
 * @throws AiveError TIME_INVALID, plus everything {@link renderFrame} throws.
 */
export async function renderFrameImages(projectDir: string, project: Project, times: number[], opts: ImageFrameOptions = {}): Promise<ImageFrame[]> {
  const { width: outW, height: outH, fps } = project.output;
  for (const t of times) {
    if (!Number.isFinite(t) || t < 0) {
      throw new AiveError("TIME_INVALID", `Cannot render a frame at time ${t}.`, "Use times of 0 seconds or more.", { t });
    }
  }
  // Compute target size: ffmpeg scales each clip during decode (no JS downscale)
  const targetW = opts.width !== undefined && opts.width > 0 ? Math.floor(opts.width) : undefined;
  const targetSize = targetW !== undefined && targetW < outW
    ? { width: targetW, height: Math.max(1, Math.round(outH * targetW / outW)) }
    : undefined;

  const stop = new AbortController();
  const onOuterAbort = (): void => stop.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (opts.signal?.aborted) stop.abort();
  const limit = limiter(DEFAULT_CONCURRENCY);
  let failure: { err: unknown } | undefined;

  const results: ImageFrame[] = new Array<ImageFrame>(times.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < times.length && !stop.signal.aborted; i = next++) {
      const t = times[i]!;
      try {
        const frame = frameAt(t, fps);
        const rgba = await renderFrame(projectDir, project, frame, { signal: stop.signal, limit, targetSize });
        const w = targetSize?.width ?? outW;
        const h = targetSize?.height ?? outH;
        results[i] = { t, frame, image: { data: rgba, width: w, height: h } };
      } catch (err) {
        failure ??= { err };
        stop.abort();
        return;
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(DEFAULT_CONCURRENCY, Math.max(1, times.length)) }, worker));
  } finally {
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
  if (failure) throw failure.err;
  if (stop.signal.aborted) throw new AiveError("FFMPEG_ABORTED", "Rendering frames was cancelled.", "Run the command again.");
  return results;
}

/** One picture of a media file's own footage, from {@link renderSourceFrames}. */
export interface RenderedSourceFrame {
  /** The requested source time in seconds. */
  t: number;
  /** The PNG file. */
  path: string;
}

/**
 * Renders the pictures of media `mediaId` itself (not the edit) at `times`, in source seconds, to PNG files named
 * `media-<id>-<ms>.png` (see {@link sourceFrameFileName}); pictures are the source's display size (rotation applied),
 * shrunk to `opts.width` when given and smaller. Each is the frame showing at that source time, read exactly like a clip frame.
 * @throws AiveError MEDIA_UNKNOWN (the project lacks the id), MEDIA_UNREADABLE (no video), TIME_INVALID,
 *   TIME_BEYOND_MEDIA (a time at or past the media's duration), plus the reader's errors.
 */
export async function renderSourceFrames(projectDir: string, project: Project, mediaId: string, times: number[], opts: RenderFramesOptions = {}): Promise<RenderedSourceFrame[]> {
  const ref = Object.hasOwn(project.media, mediaId) ? project.media[mediaId] : undefined;
  if (!ref) {
    throw new AiveError("MEDIA_UNKNOWN", `The project does not list media "${mediaId}".`, `Media ids: ${Object.keys(project.media).join(", ") || "none yet; run \`aive import <file>\`"}.`, { media: mediaId });
  }
  if (ref.info?.hasVideo === false) {
    throw new AiveError("MEDIA_UNREADABLE", `Media "${mediaId}" has no video picture, so there are no frames to look at.`, "Use a video or image file; for audio, `aive vision` and transcripts come in later phases.", { media: mediaId });
  }
  const duration = ref.info?.duration;
  const late = duration === undefined ? undefined : times.find((t) => t >= duration);
  if (late !== undefined && duration !== undefined) {
    throw new AiveError("TIME_BEYOND_MEDIA", `Time ${formatTime(late)} is past the end of media "${mediaId}" (${formatTime(duration)} long).`,
      `Use times before ${formatTime(duration)}.`, { media: mediaId, t: late, duration });
  }
  const file = resolveMediaPath(projectDir, ref, "source");
  const src = await pictureSource(project, mediaId, file);
  const plan = planLayer(src.size, undefined, src.size);
  const { size: _size, hasAlpha: _alpha, ...video } = src;
  const files = await writePictures(times, { ...opts, outDir: opts.outDir ?? projectPaths(projectDir).frames }, async (t, run) => {
    if (!plan) throw new AiveError("FRAME_UNAVAILABLE", `Media "${mediaId}" has no visible picture.`, "Re-import the file.", { media: mediaId });
    const rgba = await run.limit(() => readFrameAt({ ...video, path: file, origin: t, index: 0, fps: src.sourceFps ?? 30, plan }, { signal: run.signal }));
    return { rgba, width: plan.width, height: plan.height, name: sourceFrameFileName(mediaId, t) };
  });
  return files.map((path, i) => ({ t: times[i]!, path }));
}

/**
 * Renders the pictures of media `mediaId` at `times` (source seconds) and returns them as
 * in-memory RGBA buffers (no PNG files written). Reuses the same reader path as {@link renderSourceFrames}.
 *
 * @throws AiveError MEDIA_UNKNOWN, MEDIA_UNREADABLE, TIME_INVALID, TIME_BEYOND_MEDIA, plus the reader's errors.
 */
export async function renderSourceFrameImages(projectDir: string, project: Project, mediaId: string, times: number[], opts: ImageFrameOptions = {}): Promise<ImageFrame[]> {
  const ref = Object.hasOwn(project.media, mediaId) ? project.media[mediaId] : undefined;
  if (!ref) {
    throw new AiveError("MEDIA_UNKNOWN", `The project does not list media "${mediaId}".`, `Media ids: ${Object.keys(project.media).join(", ") || "none yet; run \`aive import <file>\`"}.`, { media: mediaId });
  }
  if (ref.info?.hasVideo === false) {
    throw new AiveError("MEDIA_UNREADABLE", `Media "${mediaId}" has no video picture, so there are no frames to look at.`, "Use a video or image file.", { media: mediaId });
  }
  const duration = ref.info?.duration;
  const late = duration === undefined ? undefined : times.find((t) => t >= duration);
  if (late !== undefined && duration !== undefined) {
    throw new AiveError("TIME_BEYOND_MEDIA", `Time ${formatTime(late)} is past the end of media "${mediaId}" (${formatTime(duration)} long).`,
      `Use times before ${formatTime(duration)}.`, { media: mediaId, t: late, duration });
  }
  for (const t of times) {
    if (!Number.isFinite(t) || t < 0) {
      throw new AiveError("TIME_INVALID", `Cannot render a frame at time ${t}.`, "Use times of 0 seconds or more.", { t });
    }
  }
  const file = resolveMediaPath(projectDir, ref, "source");
  const src = await pictureSource(project, mediaId, file);
  // Compute target size: let ffmpeg scale during decode (no JS downscale)
  const targetW = opts.width !== undefined && opts.width > 0 ? Math.floor(opts.width) : undefined;
  const targetSize = targetW !== undefined && targetW < src.size.width
    ? { width: targetW, height: Math.max(1, Math.round(src.size.height * targetW / src.size.width)) }
    : src.size;
  const plan = planLayer(src.size, undefined, targetSize);
  const { size: _size, hasAlpha: _alpha, ...video } = src;

  const stop = new AbortController();
  const onOuterAbort = (): void => stop.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (opts.signal?.aborted) stop.abort();
  const limit = limiter(DEFAULT_CONCURRENCY);
  let failure: { err: unknown } | undefined;

  const results: ImageFrame[] = new Array<ImageFrame>(times.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < times.length && !stop.signal.aborted; i = next++) {
      const t = times[i]!;
      try {
        if (!plan) throw new AiveError("FRAME_UNAVAILABLE", `Media "${mediaId}" has no visible picture.`, "Re-import the file.", { media: mediaId });
        const rgba = await limit(() => readFrameAt({ ...video, path: file, origin: t, index: 0, fps: src.sourceFps ?? 30, plan }, { signal: stop.signal }));
        results[i] = { t, image: { data: rgba, width: plan.width, height: plan.height } };
      } catch (err) {
        failure ??= { err };
        stop.abort();
        return;
      }
    }
  };
  try {
    await Promise.allSettled(Array.from({ length: Math.min(DEFAULT_CONCURRENCY, Math.max(1, times.length)) }, worker));
  } finally {
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
  if (failure) throw failure.err;
  if (stop.signal.aborted) throw new AiveError("FFMPEG_ABORTED", "Rendering frames was cancelled.", "Run the command again.");
  return results;
}
