/**
 * Exact-timestamp test media for the compositor: every frame shows its own number, so the frame a
 * reader returned can be read back from its pixels. Frame n paints the left half of the picture with
 * grey level code `n % 50` and the right half with `floor(n / 50) % 50` (level = 20 + 4·code, far
 * enough apart to survive compression and colour conversion). Files are cached by parameters under
 * `$TMPDIR/aive-test-media/`.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { makeTempDir } from "./media.ts";

/** Options for {@link makeCodedVideo}. */
export interface CodedVideoOptions {
  /** Frame rate as an ffmpeg rational, e.g. "25" or "30000/1001". */
  fps: string;
  /** Number of frames. */
  frames: number;
  container: "mp4" | "mkv" | "mov" | "ts" | "webm";
  /** Coded size (default 32x16). */
  width?: number;
  height?: number;
  /** Force 3 B-frames (libx264, non-lossless). */
  bframes?: boolean;
  /** Keyframe interval in frames (default 25). */
  gop?: number;
  /** Irregular timestamps: frame n at n/fps + 0.008·((7n) mod 5) seconds. */
  vfr?: boolean;
  /** Add an audio stream and start the video this many seconds after it. */
  videoDelay?: number;
  /** Add a second, larger video stream (index 1) with other content, which ffmpeg would pick by default. */
  secondStream?: boolean;
  /** Sample aspect ratio, e.g. "1/2". */
  sar?: string;
  /** Straight alpha: top half opaque, bottom half fully transparent (PNG codec, or VP9 with `vp9`). */
  alpha?: boolean;
  /** Encode VP9 (libvpx-vp9; with `alpha`, yuva420p in WebM). */
  vp9?: boolean;
  /** MP4 track clock (`-video_track_timescale`), e.g. 90000 or 25. */
  timescale?: number;
  /** Drop every n-th captured frame, keeping the others' timestamps (passthrough): VFR that avg/r rates do not show. */
  dropEvery?: number;
  /** Shift all timestamps by this many seconds (`-output_ts_offset`); negative ones are kept (`-avoid_negative_ts disabled`). */
  tsOffset?: number;
}

/** Root for temp files: `$AIVE_DEV_ROOT/.dev/tmp` when set, else the OS temp dir (via makeTempDir's root). */
function cacheDir(): string {
  const devRoot = process.env["AIVE_DEV_ROOT"];
  return join(devRoot ? join(devRoot, ".dev", "tmp") : (process.env["TMPDIR"] ?? "."), "aive-test-media");
}

/** Runs a binary with an argument array; rejects with the stderr tail. */
export function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${bin} exited with ${code}: ${err.slice(-2000)}`))));
  });
}

const ffmpegBin = (): string => process.env["AIVE_FFMPEG"] ?? "ffmpeg";
const ffprobeBin = (): string => process.env["AIVE_FFPROBE"] ?? "ffprobe";

const inFlight = new Map<string, Promise<string>>();

/** Generates (or reuses) a coded test video; returns its path. */
export function makeCodedVideo(opts: CodedVideoOptions): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify({ ...opts, v: 7 })).digest("hex").slice(0, 16);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = build(opts, key);
    inFlight.set(key, pending);
    pending.catch(() => inFlight.delete(key));
  }
  return pending;
}

async function build(o: CodedVideoOptions, key: string): Promise<string> {
  const dir = cacheDir();
  const out = join(dir, `coded-${key}.${o.container}`);
  try {
    await access(out);
    return out;
  } catch {
    // not cached yet
  }
  await mkdir(dir, { recursive: true });
  const part = join(dir, `coded-${key}.${randomUUID()}.part.${o.container}`);
  const w = o.width ?? 32;
  const h = o.height ?? 16;
  const level = (expr: string): string => `20+4*mod(${expr}\\,50)`;
  const code = `if(lt(X\\,W/2)\\,${level("N")}\\,${level("floor(N/50)")})`;
  const chain = [`color=c=black:s=${w}x${h}:r=${o.fps}`];
  if (o.alpha && o.vp9) {
    chain.push("format=yuva420p", `geq=lum='${code}':cb=128:cr=128:a='if(lt(Y\\,H/2)\\,255\\,0)'`);
  } else if (o.alpha) {
    // RGB grey of the same level as the luma codes; alpha 255 in the top half, 0 below
    chain.push("format=rgba", `geq=r='${code}':g='${code}':b='${code}':a='if(lt(Y\\,H/2)\\,255\\,0)'`);
  } else {
    chain.push("format=yuv420p", `geq=lum='${code}':cb=128:cr=128`);
  }
  if (o.dropEvery) chain.push(`select='not(eq(mod(n\\,${o.dropEvery})\\,${o.dropEvery - 1}))'`);
  if (o.vfr) chain.push("settb=1/90000", "setpts='(N/FRAME_RATE+0.008*mod(7*N\\,5))/TB'");
  if (o.sar) chain.push(`setsar=${o.sar}`);
  const args = ["-hide_banner", "-loglevel", "error", "-y"];
  if (o.videoDelay) args.push("-itsoffset", String(o.videoDelay));
  args.push("-f", "lavfi", "-i", chain.join(","));
  let nextInput = 1;
  let audioInput: number | undefined;
  let secondInput: number | undefined;
  if (o.videoDelay) {
    args.push("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000");
    audioInput = nextInput++;
  }
  if (o.secondStream) {
    args.push("-f", "lavfi", "-i", `testsrc=size=${w * 2}x${h * 2}:rate=${o.fps}`);
    secondInput = nextInput++;
  }
  args.push("-map", "0:v");
  if (secondInput !== undefined) args.push("-map", `${secondInput}:v`);
  if (audioInput !== undefined) args.push("-map", `${audioInput}:a`, "-c:a", "aac", "-shortest");
  args.push("-frames:v", String(o.frames));
  if (o.vp9) args.push("-c:v", "libvpx-vp9", "-lossless", "1", "-g", String(o.gop ?? 25), "-pix_fmt", o.alpha ? "yuva420p" : "yuv420p");
  else if (o.alpha) args.push("-c:v", "png", "-pix_fmt", "rgba");
  else {
    const gop = o.gop ?? 25;
    args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0");
    if (o.bframes) args.push("-preset", "veryfast", "-crf", "4", "-x264-params", "bframes=3:b-adapt=0");
    else args.push("-preset", "ultrafast", "-qp", "0");
  }
  if (o.vfr) args.push("-fps_mode", "passthrough", "-enc_time_base", "1/90000", ...(o.container === "mp4" ? ["-video_track_timescale", "90000"] : []));
  if (o.dropEvery) args.push("-fps_mode", "passthrough");
  if (o.timescale) args.push("-video_track_timescale", String(o.timescale));
  if (o.container === "mp4") args.push("-movflags", "+faststart");
  if (o.tsOffset !== undefined) args.push("-output_ts_offset", String(o.tsOffset), "-avoid_negative_ts", "disabled");
  args.push(part);
  try {
    await run(ffmpegBin(), args);
    await rename(part, out);
  } finally {
    await rm(part, { force: true });
  }
  return out;
}

/**
 * Presentation times (seconds, absolute) of every decoded frame of stream `stream`, in display
 * order, from ffprobe: `pts × time_base` computed from the integers, like the reader does.
 */
export async function framePts(file: string, stream: number): Promise<number[]> {
  return (await frameTimes(file, stream)).pts;
}

/** {@link framePts} plus the stream's time base in seconds per tick. */
export async function frameTimes(file: string, stream: number): Promise<{ pts: number[]; tb: number }> {
  const json = JSON.parse(await run(ffprobeBin(), ["-v", "error", "-select_streams", String(stream), "-show_entries", "stream=time_base:frame=pts,best_effort_timestamp", "-of", "json", file])) as {
    streams: Array<{ time_base: string }>;
    frames: Array<{ pts?: number; best_effort_timestamp?: number }>;
  };
  const [num, den] = json.streams[0]!.time_base.split("/").map(Number) as [number, number];
  return { pts: json.frames.map((f) => ((f.pts ?? f.best_effort_timestamp!) * num) / den), tb: num / den };
}

/** Grey code (0..49) shown at pixel (x, y) of an RGBA picture `w` wide; -1 when it is no code level. */
export function codeAt(rgba: Buffer, w: number, x: number, y: number): number {
  const r = rgba[(y * w + x) * 4]!;
  // decoded full-range RGB of limited-range luma Y: r ≈ (Y − 16)·255/219; PNG sources carry the level itself
  return Math.round(((r * 219) / 255 + 16 - 20) / 4);
}

/** Frame number shown by a picture of `w`×`h` made by {@link makeCodedVideo} (sampled at row `y`, default the middle). */
export function frameNumber(rgba: Buffer, w: number, h: number, y = Math.floor(h / 2)): number {
  return codeAt(rgba, w, Math.floor(w / 4), y) + 50 * codeAt(rgba, w, Math.floor((3 * w) / 4), y);
}

/** Frame number for the RGB (not luma) levels of PNG/alpha sources. */
export function frameNumberRgb(rgba: Buffer, w: number, h: number, y = Math.floor(h / 4)): number {
  const at = (x: number): number => Math.round((rgba[(y * w + x) * 4]! - 20) / 4);
  return at(Math.floor(w / 4)) + 50 * at(Math.floor((3 * w) / 4));
}

/**
 * The selection rule, computed independently from ffprobe's frame times `pts` (absolute seconds):
 * for target source time T, the index of the frame with the greatest `p = pts − startTime ≤ T + tol`,
 * or 0 before the first frame. `tol` = 0.5 ms + 1 µs (the precision project times are stored with).
 */
export function expectedFrame(pts: number[], startTime: number, target: number, tb: number): number {
  void tb; // the tolerance no longer depends on the time base
  const tol = 0.0005 + 1e-6;
  let best = 0;
  for (let n = 0; n < pts.length; n++) if (pts[n]! - startTime <= target + tol) best = n;
  return best;
}

export { makeTempDir };
