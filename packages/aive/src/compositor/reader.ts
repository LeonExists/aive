/**
 * Decodes video frames through an ffmpeg pipe: one ffmpeg process per reader, raw RGBA frames out.
 * ffmpeg only decodes, crops and scales here (SPEC.md §3.3); frame selection, blending and
 * everything else is aive's own code.
 *
 * Selection rule (the single rule for `aive frames` and the renderer): output frame k of a clip shows
 * the source frame with the greatest presentation time `p ≤ T(k) + TOL`, where
 * `p = pts − startTime` (seconds, `startTime` = the video stream's first presentation time),
 * `T(k) = clipSourceTime(origin, k, fps)` and TOL = {@link selectTolerance} of the stream's time base
 * (half a tick, at most 0.5 ms, plus 1 µs).
 * Before the first frame, the first frame shows.
 *
 * How: ffmpeg decodes every frame from the keyframe at or before T(first) (`-noaccurate_seek`, so
 * frames before the seek point arrive too, `-copyts` so timestamps are the container's own), drops
 * frames far before the target before any scaling (`select`), and prints each remaining frame's pts
 * (`showinfo`, stderr) next to its pixels (stdout). This module then picks frames by the rule.
 * `readFrameAt` is this same reader asked for one frame, so random access and sequential reading
 * cannot diverge: same arguments, same selection, byte-identical pixels.
 * If the first delivered frame is after T(first) + TOL (the frame on screen may have been dropped
 * by the window, or the seek landed late), the reader retries without the window, then from
 * earlier, then gives up with FRAME_SEEK_FAILED; it never pads with a wrong frame.
 *
 * Only "clean" sources are decoded directly (import normalises the rest, see probe.ts
 * `uncleanReasons`); a source without a known, non-negative start time is refused.
 *
 * Known limits: decoding is 8 bit per channel (10-bit / HDR sources are converted to 8-bit RGB,
 * no tone mapping); open-GOP sources may differ between random access and sequential reading for
 * the frames right after a non-IDR keyframe.
 */
import { spawn } from "node:child_process";
import { AiveError } from "../core/errors.ts";
import { clipSourceTime } from "../core/timeline.ts";
import { resolveBinaries } from "../engine/ffmpeg.ts";
import type { LayerPlan } from "./geometry.ts";

/**
 * @deprecated The tolerance now depends on the stream's time base: see {@link selectTolerance}.
 * Kept (with its old value) only so existing imports keep compiling.
 */
export const SELECT_TOLERANCE = 0.002;
/** How much earlier each retry seeks when a seek landed after the target (seconds). */
const SEEK_RETRY_BACKOFF = [3, 30] as const;
/** Length of the stderr tail kept for error messages. */
const STDERR_CHARS = 4000;
/** Longest wait for a frame's timestamp record once its pixels arrived (it is printed before them). */
const RECORD_TIMEOUT_MS = 30_000;

/** The video stream to decode: the file plus what probe found out about it. */
export interface VideoSource {
  path: string;
  /** Absolute ffprobe index of the video stream (`MediaInfo.videoStream`). */
  stream: number;
  /** Presentation time of the stream's first frame in seconds (`MediaInfo.startTime`): source time 0. Must be known and >= 0. */
  startTime: number;
  /** YUV→RGB matrix for ffmpeg's `in_color_matrix` (`MediaInfo.colorMatrix`): "bt709", "bt601", "bt2020". */
  colorMatrix: string;
  /** Decoder forced with `-c:v` before `-i` (e.g. "libvpx-vp9" for VP9 with alpha); default: ffmpeg's choice. */
  decoder?: string;
  /** The source's frame rate (`MediaInfo.fps`): sizes the window of frames kept before the target. Default: assume >= 3 fps. */
  sourceFps?: number;
}

/** What to read: clip frames `index … index + frames − 1` of a clip starting at source time `origin`. */
export interface ReadSource extends VideoSource {
  /** Source time of the clip's frame 0 (the clip's in-point). */
  origin: number;
  /** First clip-relative frame to deliver (>= 0). Frame k shows source time `clipSourceTime(origin, k, fps)`. */
  index: number;
  /** Number of frames to deliver (>= 1). */
  frames: number;
  /** Output frame rate (canonicalised like the timeline: 29.97 = 30000/1001). */
  fps: number;
  plan: LayerPlan;
}

/** Options for {@link openVideoReader}. */
export interface ReaderOptions {
  /** Aborting kills ffmpeg; iteration then throws FFMPEG_ABORTED (checked before every frame and while waiting). */
  signal?: AbortSignal;
}

/** The frame iterator returned by {@link openVideoReader}. */
export interface VideoReader extends AsyncGenerator<Buffer, void, undefined> {
  /** Frames past the end of the video stream (filled with its last frame). Final after iteration ends. */
  readonly shortfall: number;
  /** Process id of the current ffmpeg once the first frame was requested; undefined before that. */
  readonly pid: number | undefined;
}

/**
 * Tolerance of the selection rule for a stream time base of `tb` seconds per tick:
 * `min(tb / 2, 0.5 ms) + 1 µs`. Half a tick absorbs timestamps rounded to the clock (90 kHz MP4 at
 * 23.976 fps, 1 ms Matroska ticks); the 0.5 ms cap keeps coarse clocks (e.g. 1/25) from picking
 * the next frame early.
 */
export function selectTolerance(tb: number): number {
  return Math.min(tb / 2, 0.0005) + 1e-6;
}

/** Shortest decimal for an ffmpeg expression (no exponent notation). */
const num = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(9).replace(/0+$/, ""));

/**
 * The `-vf` chain: optionally drop frames before absolute time `from` (before any pixel work), crop
 * the planned source rectangle (given in display pixels; mapped to the decoded picture with
 * `iw`/`ih`, which also corrects anamorphic pixels), scale it to the layer size while converting to
 * full-range RGBA with the source's matrix, then report each frame's pts.
 */
export function readerFilters(plan: LayerPlan, colorMatrix: string, from?: number): string {
  const { src, srcSize } = plan;
  const lo = (dim: "iw" | "ih", v: number, size: number): string => `floor(${dim}*${num(v)}/${num(size)})`;
  const hi = (dim: "iw" | "ih", v: number, size: number): string => `ceil(${dim}*${num(v)}/${num(size)})`;
  const x0 = lo("iw", src.x, srcSize.width);
  const x1 = hi("iw", src.x + src.w, srcSize.width);
  const y0 = lo("ih", src.y, srcSize.height);
  const y1 = hi("ih", src.y + src.h, srcSize.height);
  const full = src.x === 0 && src.y === 0 && src.w === srcSize.width && src.h === srcSize.height;
  return [
    ...(from !== undefined ? [`select='gte(t,${from.toFixed(6)})'`] : []),
    ...(full ? [] : [`crop=w='${x1}-${x0}':h='${y1}-${y0}':x='${x0}':y='${y0}':exact=1`]),
    `scale=w=${plan.width}:h=${plan.height}:flags=bicubic+accurate_rnd+full_chroma_int:in_color_matrix=${colorMatrix}:in_range=auto:out_range=full`,
    "format=rgba",
    "showinfo=checksum=0",
  ].join(",");
}

/**
 * The ffmpeg argument list of one decode attempt: seek to absolute container time `seek` (none if
 * undefined) and, with `from`, drop frames before absolute time `from` inside ffmpeg.
 */
export function readerArgs(src: VideoSource & { plan: LayerPlan }, seek: number | undefined, from?: number): string[] {
  return [
    "-hide_banner", "-nostdin", "-nostats", "-loglevel", "info",
    "-copyts", "-seek_timestamp", "1", "-noaccurate_seek",
    ...(seek !== undefined ? ["-ss", seek.toFixed(6)] : []),
    ...(src.decoder ? ["-c:v", src.decoder] : []),
    "-i", src.path,
    "-map", `0:${src.stream}`, "-an", "-sn", "-dn",
    "-vf", readerFilters(src.plan, src.colorMatrix, from),
    "-fps_mode", "passthrough",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ];
}

/**
 * Starts decoding lazily (ffmpeg is spawned on the first `next()`) and yields exactly `frames` RGBA
 * buffers of `plan.width * plan.height * 4` bytes, selected by the module's rule.
 * Buffers are **read-only**: when the output rate is above the source rate, or past the end of the
 * stream, the same buffer is yielded more than once. Backpressure: ffmpeg is only read as fast as
 * the consumer iterates. Stopping early (`return()`), aborting or an error kills ffmpeg and waits
 * for it to exit.
 * @throws AiveError FFMPEG_FAILED (details: `args`, `stderrTail`), FFMPEG_ABORTED, FFMPEG_NOT_FOUND,
 *   FRAME_UNAVAILABLE when the stream yields no frame at all, FRAME_SEEK_FAILED when the start time
 *   is unknown/negative or seeking cannot reach the frame (re-import: the file is normalised).
 */
export function openVideoReader(src: ReadSource, opts: ReaderOptions = {}): VideoReader {
  const state = { shortfall: 0, pid: undefined as number | undefined };
  return Object.defineProperties(run(src, opts, state), {
    shortfall: { get: () => state.shortfall },
    pid: { get: () => state.pid },
  }) as VideoReader;
}

/** One decoded frame and its presentation time relative to the stream start. */
export interface DecodedFrame {
  data: Buffer;
  p: number;
}

const aborted = (): AiveError => new AiveError("FFMPEG_ABORTED", "Frame reading was cancelled.", "Run the command again.");

/** `showinfo` lines: `config in time_base: 1/12800` and `n:   3 pts:  27136 pts_time:…`. */
const TB_RE = /Parsed_showinfo_\d+ .*config in time_base: (\d+)\/(\d+)/;
const PTS_RE = /Parsed_showinfo_\d+ .*\bn:\s*(\d+)\s+pts:\s*(-?\d+|NOPTS)\b/;

/** The per-frame timestamp records ffmpeg prints on stderr, collected and checked. */
export interface ShowinfoLog {
  /** Feeds raw stderr text (any chunking). */
  push(text: string): void;
  /** stderr has ended. */
  end(): void;
  /** Stream time base in seconds per tick, once ffmpeg printed it. */
  readonly timeBase: number | undefined;
  /** Last non-showinfo stderr output, for error messages. */
  readonly tail: string;
  /**
   * Time `p` of frame `n` (0-based). Waits for its record, at most `timeoutMs`, aborting with `signal`.
   * @throws AiveError FFMPEG_FAILED (records missing, out of step, or a timeout), FRAME_SEEK_FAILED
   *   (a frame without timestamp), FFMPEG_ABORTED.
   */
  timeOf(n: number, signal?: AbortSignal, timeoutMs?: number): Promise<number>;
}

/** A {@link ShowinfoLog} for a stream starting at `startTime`; `details` go into its errors. */
export function showinfoLog(startTime: number, details: Record<string, unknown> = {}): ShowinfoLog {
  const times: number[] = [];
  let tb: [number, number] | undefined;
  let tail = "";
  let pending = "";
  let ended = false;
  let failure: AiveError | undefined;
  const waiters = new Set<() => void>();
  const wake = (): void => {
    for (const w of [...waiters]) w();
  };
  const fail = (message: string, code = "FFMPEG_FAILED", hint = "Re-import the file (`aive import`) so it is normalised; details.stderrTail has ffmpeg's output."): void => {
    failure ??= new AiveError(code, message, hint, { ...details, stderrTail: tail.trim() });
  };
  const onLine = (line: string): void => {
    const t = TB_RE.exec(line);
    if (t) {
      tb = [Number(t[1]), Number(t[2])];
      return;
    }
    const m = PTS_RE.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (n !== times.length) fail(`ffmpeg's frame records are out of step: expected frame ${times.length}, got ${n} (the stream may change format midway).`);
      else if (m[2] === "NOPTS") fail(`Frame ${n} has no timestamp.`, "FRAME_SEEK_FAILED");
      else if (!tb) fail("ffmpeg reported a frame before its time base.");
      else times.push((Number(m[2]) * tb[0]) / tb[1] - startTime);
      wake();
      return;
    }
    if (!line.includes("Parsed_showinfo_")) tail = (tail + line + "\n").slice(-STDERR_CHARS);
  };
  return {
    push(text) {
      const parts = (pending + text).split(/\r?\n|\r/);
      pending = parts.pop() ?? "";
      for (const line of parts) onLine(line);
    },
    end() {
      if (pending) onLine(pending);
      pending = "";
      ended = true;
      wake();
    },
    get timeBase() {
      return tb ? tb[0] / tb[1] : undefined;
    },
    get tail() {
      return tail;
    },
    async timeOf(n, signal, timeoutMs = RECORD_TIMEOUT_MS) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (signal?.aborted) throw aborted();
        if (n < times.length) return times[n]!;
        if (failure) throw failure;
        if (ended) fail(`ffmpeg delivered frame ${n} without its timestamp record.`);
        else if (Date.now() >= deadline) fail(`No timestamp record for frame ${n} within ${timeoutMs} ms.`);
        if (failure) throw failure;
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            waiters.delete(done);
            resolve();
          };
          const timer = setTimeout(done, Math.max(1, deadline - Date.now()));
          signal?.addEventListener("abort", done, { once: true });
          waiters.add(done);
        });
      }
    },
  };
}

/**
 * Cuts `stdout` into frames of `frameSize` bytes and pairs each with its time from `log`.
 * A trailing partial frame is an error. Exported for tests (fed by stub streams).
 * @throws AiveError FFMPEG_FAILED (partial frame, missing records), FFMPEG_ABORTED, see {@link ShowinfoLog.timeOf}.
 */
export async function* pairFrames(
  stdout: AsyncIterable<Buffer>,
  log: ShowinfoLog,
  frameSize: number,
  opts: { signal?: AbortSignal; recycle?: () => Buffer | undefined; timeoutMs?: number } = {},
): AsyncGenerator<DecodedFrame, void, undefined> {
  let n = 0;
  let cur: Buffer | undefined;
  let filled = 0;
  for await (const chunk of stdout) {
    let off = 0;
    while (off < chunk.length) {
      cur ??= opts.recycle?.() ?? Buffer.allocUnsafe(frameSize);
      const take = Math.min(frameSize - filled, chunk.length - off);
      chunk.copy(cur, filled, off, off + take);
      filled += take;
      off += take;
      if (filled === frameSize) {
        const data = cur;
        cur = undefined;
        filled = 0;
        const p = await log.timeOf(n++, opts.signal, opts.timeoutMs);
        yield { data, p };
      }
    }
  }
  if (opts.signal?.aborted) throw aborted();
  if (filled > 0) {
    throw new AiveError("FFMPEG_FAILED", `ffmpeg's output ended inside frame ${n} (${filled} of ${frameSize} bytes).`,
      "The media file may be damaged; details.stderrTail has ffmpeg's output.", { stderrTail: log.tail.trim() });
  }
}

/** One running ffmpeg: decoded frames with their times, in presentation order. */
interface Decoder {
  frames: AsyncGenerator<DecodedFrame, void, undefined>;
  log: ShowinfoLog;
  pid: number | undefined;
}

/** Spawns one ffmpeg (seek to absolute `seek`, keep frames from absolute `from`) and pairs its output. */
function startDecoder(src: ReadSource, seek: number | undefined, from: number | undefined, signal: AbortSignal | undefined, recycle: () => Buffer | undefined): Decoder {
  const frameSize = src.plan.width * src.plan.height * 4;
  const { ffmpeg } = resolveBinaries();
  const args = readerArgs(src, seek, from);
  const child = spawn(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const log = showinfoLog(src.startTime, { args, path: src.path });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => log.push(d));
  child.stderr.on("close", () => log.end());

  let spawnError: NodeJS.ErrnoException | undefined;
  let finished = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (err: NodeJS.ErrnoException) => {
      spawnError = err;
      finished = true;
      resolve({ code: null, signal: null });
    });
    child.once("close", (code, sig) => {
      finished = true;
      resolve({ code, signal: sig });
    });
  });
  let wasAborted = false;
  const onAbort = (): void => {
    wasAborted = true;
    child.kill("SIGKILL"); // ffmpeg has no output file to finish: no reason to be gentle
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  /** The error for how ffmpeg ended, or undefined after a clean exit. */
  const exitError = async (): Promise<Error | undefined> => {
    const { code, signal: sig } = await exited;
    if (wasAborted) return aborted();
    if (spawnError) {
      if (spawnError.code === "ENOENT") {
        return new AiveError("FFMPEG_NOT_FOUND", `ffmpeg was not found (tried "${ffmpeg}").`,
          "Install ffmpeg, put it on PATH, or set AIVE_FFMPEG to its full path.", { ffmpeg });
      }
      return spawnError;
    }
    if (code !== 0) {
      return new AiveError("FFMPEG_FAILED", sig ? `ffmpeg was killed by signal ${sig}.` : `ffmpeg exited with code ${code}.`,
        "Check the ffmpeg output in details.stderrTail; the media file may be damaged or missing.",
        { args, stderrTail: log.tail.trim(), path: src.path });
    }
    return undefined;
  };

  async function* frames(): AsyncGenerator<DecodedFrame, void, undefined> {
    try {
      try {
        yield* pairFrames(child.stdout as AsyncIterable<Buffer>, log, frameSize, { signal, recycle });
      } catch (err) {
        if (finished || wasAborted) throw (await exitError()) ?? err; // ffmpeg's own failure explains it better
        throw err;
      }
      const err = await exitError();
      if (err) throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (!finished) child.kill("SIGKILL");
      child.stdout.destroy();
      await exited;
    }
  }
  return { frames: frames(), log, pid: child.pid };
}

/** One decode attempt: where to seek (source time) and whether to drop frames before a window. */
interface Attempt {
  seek?: number;
  window?: boolean;
}

async function* run(src: ReadSource, opts: ReaderOptions, state: { shortfall: number; pid: number | undefined }): AsyncGenerator<Buffer, void, undefined> {
  const { signal } = opts;
  const check = (): void => {
    if (signal?.aborted) throw aborted();
  };
  check();
  if (typeof src.startTime !== "number" || !Number.isFinite(src.startTime) || src.startTime < 0) {
    throw new AiveError("FRAME_SEEK_FAILED", `${src.path} has no usable start time (${String(src.startTime)}); its frames cannot be timed exactly.`,
      "Re-import the file (`aive import`): files with missing or negative timestamps are normalised.", { path: src.path, startTime: src.startTime });
  }
  const at = (j: number): number => clipSourceTime(src.origin, src.index + j, src.fps);
  const t0 = at(0);
  // Frames more than W before the target are never on screen at it: drop them before scaling.
  const windowSize = Math.max(1, 3 / (src.sourceFps !== undefined && src.sourceFps > 0 ? src.sourceFps : 3));

  // A spare buffer: a decoded frame that was never yielded can be reused for the next one.
  let spare: Buffer | undefined;
  const recycle = (): Buffer | undefined => {
    const b = spare;
    spare = undefined;
    return b;
  };

  // Attempts: at the target with the window, without it, then earlier; no seek for targets at the start.
  const attempts: Attempt[] = [];
  if (t0 > 0) {
    attempts.push({ seek: t0, window: t0 - windowSize > 0 }, { seek: t0 });
    for (const back of SEEK_RETRY_BACKOFF) attempts.push(t0 - back > 0 ? { seek: t0 - back } : {});
  } else attempts.push({});
  const plan = attempts.filter((a, i) => attempts.findIndex((b) => b.seek === a.seek && !!b.window === !!a.window) === i);

  for (let a = 0; a < plan.length; a++) {
    check();
    const { seek, window } = plan[a]!;
    const abs = (t: number): number => src.startTime + t;
    const decoder = startDecoder(src, seek === undefined ? undefined : abs(seek), window ? abs(t0 - windowSize) : undefined, signal, recycle);
    state.pid = decoder.pid;
    const it = decoder.frames;
    try {
      let next = await it.next();
      if (next.done) {
        if ((seek !== undefined || window) && a + 1 < plan.length) continue; // seeked or windowed past everything: try earlier
        throw new AiveError("FRAME_UNAVAILABLE", `No video frame at ${t0.toFixed(3)} s in ${src.path}.`,
          "The clip reaches past the end of its media: shorten the clip (`out`) or move its in-point earlier.",
          { path: src.path, start: t0 });
      }
      const tol = selectTolerance(decoder.log.timeBase ?? 0);
      const target = (j: number): number => at(j) + tol;
      if (seek !== undefined && next.value.p > target(0)) {
        // The frame on screen at the target lies before what this attempt delivered.
        if (a + 1 < plan.length) continue;
        throw new AiveError("FRAME_SEEK_FAILED",
          `Seeking in ${src.path} lands after ${t0.toFixed(3)} s (first frame at ${next.value.p.toFixed(3)} s); the exact frame cannot be read.`,
          "Re-import the file (`aive import`): files that seek badly are normalised.",
          { path: src.path, target: t0, landed: next.value.p });
      }

      let j = 0;
      let prev: DecodedFrame | undefined;
      let prevYielded = false;
      let gap = 0; // last inter-frame distance, for the end of the stream
      while (!next.done) {
        const cur = next.value;
        let curYielded = false;
        // every target before this frame's time shows the previous frame (or, before the first frame, this one)
        while (j < src.frames && cur.p > target(j)) {
          check();
          const show = prev ?? cur;
          if (show === cur) curYielded = true;
          else prevYielded = true;
          j++;
          yield show.data;
        }
        if (j >= src.frames) return;
        if (prev) {
          gap = cur.p - prev.p;
          if (!prevYielded) spare = prev.data; // nobody holds it: reuse it for a later frame
        }
        prev = cur;
        prevYielded = curYielded;
        next = await it.next();
      }
      // End of stream: the last frame stays on screen; targets past its duration count as shortfall.
      const last = prev!;
      for (; j < src.frames; j++) {
        check();
        if (gap > 0 && at(j) >= last.p + gap) state.shortfall++;
        yield last.data;
      }
      return;
    } finally {
      await it.return(undefined);
    }
  }
}

/**
 * Reads the single frame `index` of a clip (see {@link ReadSource}): exactly the frame the sequential
 * reader yields for that index, because it is that reader asked for one frame.
 * @throws like {@link openVideoReader}.
 */
export async function readFrameAt(src: Omit<ReadSource, "frames">, opts: ReaderOptions = {}): Promise<Buffer> {
  const reader = openVideoReader({ ...src, frames: 1 }, opts);
  try {
    const r = await reader.next();
    if (r.done) throw new AiveError("FRAME_UNAVAILABLE", `No video frame for clip frame ${src.index} in ${src.path}.`, "Check the clip's in/out points.", { path: src.path });
    return r.value;
  } finally {
    await reader.return(undefined);
  }
}
