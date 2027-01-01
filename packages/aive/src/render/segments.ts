/**
 * Video segments: the rendered frame range is cut at multiples of `segFrames` counted from frame 0,
 * so a range render and a full render share the segments they have in common. Each segment is one
 * encoder run fed with raw RGBA frames from per-layer video readers and the compositor, and is cached
 * under a content key over everything that decides its pixels and its encoding (cache.ts).
 *
 * Segment container: MP4. Measured with ffmpeg 9.1 (libx264 with B-frames, x265, VideoToolbox H.264
 * and HEVC, at 23.976, 25, 29.97/30 and 59.94 fps, up to 150 joins): joining MP4 segments with the
 * concat demuxer and `-c copy` keeps every frame with exact, uniform frame durations (the edit list
 * that B-frames need is per segment and handled by the demuxer). MPEG-TS also keeps every frame but
 * its 90 kHz clock cannot represent 1001-based frame durations exactly (3753/3754 ticks at 23.976),
 * which leaves ±1 tick of jitter in the final file.
 */
import { Readable } from "node:stream";
import { AiveError } from "../core/errors.ts";
import { canonicalFps, clipFrames, fpsRational, spans } from "../core/timeline.ts";
import type { Project } from "../core/types.ts";
import { composite, type CompositeLayer } from "../compositor/composite.ts";
import type { PictureSource } from "../compositor/frames.ts";
import { planLayer, type LayerPlan } from "../compositor/geometry.ts";
import { openVideoReader, type VideoReader } from "../compositor/reader.ts";
import { runFfmpeg, runFfprobeJson } from "../engine/ffmpeg.ts";
import { encoderArgs, type EncodeQuality, type EncoderInfo } from "../engine/encoders.ts";
import type { MediaLookup } from "./media.ts";

/** A run of output frames [first, end). */
export interface FrameRange {
  first: number;
  end: number;
}

/** Frames per segment for a segment length in seconds: `round(seconds · fps)`, at least 1. */
export function segmentLength(segmentSeconds: number, fps: number): number {
  if (!(segmentSeconds > 0) || !Number.isFinite(segmentSeconds)) {
    throw new AiveError("SETTING_INVALID", `Segment length must be a number of seconds above 0, got ${segmentSeconds}.`,
      "Set render.segmentSeconds to a value such as 30.", { segmentSeconds });
  }
  return Math.max(1, Math.round(segmentSeconds * fps));
}

/** Splits `range` at the multiples of `segFrames` (counted from frame 0). */
export function splitSegments(range: FrameRange, segFrames: number): FrameRange[] {
  const out: FrameRange[] = [];
  for (let first = range.first; first < range.end;) {
    const end = Math.min(range.end, (Math.floor(first / segFrames) + 1) * segFrames);
    out.push({ first, end });
    first = end;
  }
  return out;
}

/** Microseconds from frame `from` to frame `to`, rounded: exact integer maths. */
function microsBetween(from: number, to: number, fps: number): number {
  const { num, den } = canonicalFps(fps);
  return Math.floor((2 * (to - from) * den * 1_000_000 + num) / (2 * num));
}

/** Microseconds as an exact decimal string of seconds. */
const microsText = (us: number): string => `${Math.floor(us / 1e6)}.${String(us % 1e6).padStart(6, "0")}`;

/**
 * The ffconcat list joining the segment files (names relative to the list). Each entry carries its
 * `duration` as the difference of rounded cumulative times from the first frame, so the demuxer's
 * running sum (in microseconds) lands exactly on every join, however many segments there are.
 */
export function concatList(ranges: FrameRange[], fps: number, names: string[]): string {
  const first = ranges[0]?.first ?? 0;
  const lines = ranges.map((r, i) => {
    const us = microsBetween(first, r.end, fps) - microsBetween(first, r.first, fps);
    return `file '${names[i]}'\nduration ${microsText(us)}\n`;
  });
  return `ffconcat version 1.0\n${lines.join("")}`;
}

/** One picture layer of a span: which clip frames to decode and where they land. */
export interface LayerJob {
  clipId: string;
  file: string;
  /** Media identity (fingerprint, size, mtime) for the cache key. */
  identity: string;
  picture: PictureSource;
  plan: LayerPlan;
  /** Source time of the clip's frame 0 (its in-point). */
  origin: number;
  /** Clip frame shown at the span's first frame. */
  index: number;
}

/** A run of output frames [first, end) showing the same layers (bottom first); no layers = background. */
export interface SpanJob extends FrameRange {
  layers: LayerJob[];
}

/** Plans the spans of one segment: for each run of frames, the visible layers and what to decode for them. */
export async function planSpans(project: Project, range: FrameRange, media: MediaLookup): Promise<SpanJob[]> {
  const { width, height, fps } = project.output;
  const out = { width, height };
  const result: SpanJob[] = [];
  for (const span of spans(project, fps, range)) {
    const layers: LayerJob[] = [];
    for (const rc of span.video) {
      const facts = await media(rc.mediaId, rc.clip.id);
      const picture = await facts.picture();
      const plan = planLayer(picture.size, rc.clip.transform, out);
      if (!plan) continue;
      layers.push({ clipId: rc.clip.id, file: facts.file, identity: facts.identity, picture, plan, origin: rc.srcIn, index: span.first - clipFrames(rc, fps).first });
    }
    result.push({ first: span.first, end: span.end, layers });
  }
  return result;
}

/** How video is encoded: shared by every segment of a render. */
export interface VideoSettings {
  width: number;
  height: number;
  fps: number;
  background: [number, number, number];
  encoder: EncoderInfo;
  quality: EncodeQuality;
  /** Encoder threads, 0 = ffmpeg's choice. */
  threads: number;
}

/** The `-vf` chain: RGB → YUV 4:2:0 with the BT.709 matrix into limited range (in the scaler, so the matrix is applied in this step), then the frames are tagged BT.709 so every encoder writes the tags. */
export const ENCODE_FILTERS = "scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd,format=yuv420p," +
  "setparams=range=limited:colorspace=bt709:color_primaries=bt709:color_trc=bt709";

/** The encoder's output options (everything after the raw-video input, threads included), without the output file. */
export function videoEncodeArgs(s: VideoSettings): string[] {
  return [
    "-vf", ENCODE_FILTERS,
    ...encoderArgs(s.encoder, s.quality),
    ...(s.threads > 0 ? ["-threads", String(s.threads)] : []),
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
    "-r", fpsRational(s.fps), "-an", "-sn", "-dn", "-f", "mp4",
  ];
}

/**
 * Content key input of a segment: renderer version and ffmpeg build, output size, rate and background,
 * encoder and its effective arguments, and per span (relative to the segment) every layer's media identity,
 * decode facts, plan, origin and first clip frame.
 */
export function videoKeyInput(base: { version: string; ffmpeg: string }, s: VideoSettings, range: FrameRange, jobs: SpanJob[]): unknown {
  return {
    ...base, kind: "video",
    out: { w: s.width, h: s.height, fps: fpsRational(s.fps), bg: s.background },
    enc: { name: s.encoder.name, codec: s.encoder.codec, quality: s.quality, args: videoEncodeArgs(s) },
    frames: range.end - range.first,
    spans: jobs.map((j) => ({
      at: j.first - range.first, n: j.end - j.first,
      layers: j.layers.map((l) => ({
        media: l.identity, stream: l.picture.stream, start: l.picture.startTime, matrix: l.picture.colorMatrix, alpha: l.picture.hasAlpha,
        decoder: l.picture.decoder ?? null, srcFps: l.picture.sourceFps ?? null,
        plan: l.plan, origin: l.origin, index: l.index,
      })),
    })),
  };
}

/**
 * The frames of one segment, in order: per span one sequential reader per layer, composited over the
 * background; gap frames are one shared background buffer. Yielded buffers are read-only.
 */
export async function* segmentFrames(jobs: SpanJob[], s: VideoSettings, signal: AbortSignal, onFrame?: () => void): AsyncGenerator<Buffer, void, undefined> {
  const target = { width: s.width, height: s.height, background: s.background };
  let background: Buffer | undefined;
  for (const job of jobs) {
    const n = job.end - job.first;
    if (job.layers.length === 0) {
      background ??= composite([], target);
      for (let k = 0; k < n; k++) {
        yield background;
        onFrame?.();
      }
      continue;
    }
    const readers: VideoReader[] = job.layers.map((l) => openVideoReader({
      ...l.picture, path: l.file, origin: l.origin, index: l.index, frames: n, fps: s.fps, plan: l.plan,
    }, { signal }));
    try {
      for (let k = 0; k < n; k++) {
        const next = await Promise.all(readers.map((r) => r.next()));
        const layers = next.map((r, i): CompositeLayer => {
          if (r.done) throw new Error(`video reader for clip "${job.layers[i]!.clipId}" ended early`); // the reader always yields `frames` frames
          const { plan, picture } = job.layers[i]!;
          return { data: r.value, width: plan.width, height: plan.height, x: plan.x, y: plan.y, opacity: plan.opacity, opaque: !picture.hasAlpha };
        });
        yield composite(layers, target);
        onFrame?.();
      }
    } finally {
      await Promise.all(readers.map((r) => r.return(undefined)));
    }
  }
}

/** Number of video packets (= frames) in an encoded segment, from the container index. */
async function packetCount(file: string): Promise<number> {
  const out = (await runFfprobeJson(["-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", file])) as { streams?: Array<{ nb_read_packets?: string }> };
  return Number(out.streams?.[0]?.nb_read_packets ?? NaN);
}

/** Presentation time (seconds) of the first and last packet of an encoded segment: tells a lost start from a lost end. Diagnostics only. */
async function packetSpan(file: string): Promise<{ firstPts?: number; lastPts?: number }> {
  try {
    const out = (await runFfprobeJson(["-select_streams", "v:0", "-show_entries", "packet=pts_time", file])) as { packets?: Array<{ pts_time?: string }> };
    const times = (out.packets ?? []).map((p) => Number(p.pts_time)).filter(Number.isFinite);
    return times.length === 0 ? {} : { firstPts: Math.min(...times), lastPts: Math.max(...times) };
  } catch {
    return {};
  }
}

/** Times one segment is encoded when the encoder wrote the wrong number of frames (a hardware encoder can lose frames under load, see {@link encodeSegment}). */
const COUNT_ATTEMPTS = 2;

/** Frames buffered between the compositor and the encoder. */
const PREFETCH_FRAMES = 2;

/** Thrown when the encoder itself (not a reader) failed: the trigger for the hardware → CPU fallback. */
export class EncodeError extends AiveError {}

/** Options of {@link encodeSegment}. */
export interface EncodeSegmentOptions {
  signal?: AbortSignal;
  /** Called once per composited frame. Frames of a repeated attempt are not reported again. */
  onFrame?: () => void;
  /** Test seam: counts the frames of the encoded file (default: ffprobe packet count). */
  countFrames?: (file: string) => Promise<number>;
}

/**
 * Encodes one segment into `outFile` (MP4, video only): raw RGBA frames are piped into one ffmpeg,
 * respecting stdin backpressure. Aborting, or any reader/encoder error, kills all processes and waits
 * for them to exit; the caller removes `outFile`.
 *
 * The encoded file must hold exactly one frame per input frame. If it does not, the encoder lost
 * frames (seen once with VideoToolbox: 896 of 900, never reproduced in ~300 controlled runs, so most
 * likely the hardware encoder dropping frames under load); the segment is then encoded once more
 * before the error is raised, so a one-off glitch does not make `auto` abandon the hardware encoder
 * for the whole render.
 * @throws EncodeError (code ENCODE_FAILED) when the encoder fails; reader errors as they are; FFMPEG_ABORTED.
 */
export async function encodeSegment(jobs: SpanJob[], s: VideoSettings, outFile: string, opts: EncodeSegmentOptions = {}): Promise<void> {
  let forwarded = 0; // frames already reported, so a second attempt does not count them twice
  for (let attempt = 1; ; attempt++) {
    let seen = 0;
    const onFrame = opts.onFrame && (() => {
      if (++seen > forwarded) {
        forwarded = seen;
        opts.onFrame!();
      }
    });
    try {
      return await encodeAttempt(jobs, s, outFile, { ...opts, ...(onFrame ? { onFrame } : {}) }, attempt);
    } catch (err) {
      const lostFrames = err instanceof EncodeError && err.details?.["written"] !== undefined;
      if (!lostFrames || attempt >= COUNT_ATTEMPTS || opts.signal?.aborted) throw err;
    }
  }
}

/** One encoder run of {@link encodeSegment}. */
async function encodeAttempt(jobs: SpanJob[], s: VideoSettings, outFile: string, opts: EncodeSegmentOptions, attempt: number): Promise<void> {
  const ctl = new AbortController();
  const onOuterAbort = (): void => ctl.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  if (opts.signal?.aborted) ctl.abort();
  let sourceError: unknown;
  // Prefetch: frames keep being decoded and composited while the encoder drains the previous ones.
  const source = Readable.from(segmentFrames(jobs, s, ctl.signal, opts.onFrame), { objectMode: false, highWaterMark: PREFETCH_FRAMES * s.width * s.height * 4 });
  source.on("error", (err) => {
    sourceError ??= err;
    ctl.abort();
  });
  const args = [
    "-loglevel", "error", "-nostats",
    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${s.width}x${s.height}`, "-framerate", fpsRational(s.fps), "-i", "pipe:0",
    ...videoEncodeArgs(s), "-y", outFile,
  ];
  try {
    await runFfmpeg(args, { stdin: source, signal: ctl.signal });
    if (sourceError) throw sourceError;
    const expected = jobs.reduce((n, j) => n + j.end - j.first, 0);
    const written = await (opts.countFrames ?? packetCount)(outFile);
    if (written !== expected) {
      throw new EncodeError("ENCODE_FAILED", `Encoder ${s.encoder.name} wrote ${written} frames instead of ${expected}.`,
        "Try another encoder (`aive render --encoder cpu`).", { encoder: s.encoder.name, expected, written, attempt, ...(await packetSpan(outFile)) });
    }
  } catch (err) {
    if (err instanceof EncodeError) throw err;
    if (sourceError) throw sourceError;
    if (opts.signal?.aborted) throw new AiveError("RENDER_ABORTED", "Rendering was cancelled.", "Run the command again; finished segments are reused.");
    if (err instanceof AiveError && err.code === "FFMPEG_FAILED") {
      const tail = typeof err.details?.["stderrTail"] === "string" ? err.details["stderrTail"] : "";
      const why = tail.split("\n").map((l) => l.replace(/^\[[^\]]*\]\s*/, "").trim()).filter(Boolean).slice(0, 2).join("; ");
      throw new EncodeError("ENCODE_FAILED", `Encoder ${s.encoder.name} failed: ${why || err.message}`,
        "Try another encoder (`aive render --encoder cpu`), or check details.stderrTail.", { ...err.details, encoder: s.encoder.name });
    }
    throw err;
  } finally {
    ctl.abort(); // stops readers that are still running (no-op after a clean finish)
    opts.signal?.removeEventListener("abort", onOuterAbort);
    if (!source.closed) {
      source.destroy();
      await new Promise<void>((resolve) => source.once("close", () => resolve()));
    }
  }
}
