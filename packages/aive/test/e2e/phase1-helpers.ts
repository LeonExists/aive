/** Helpers for the Phase 1 acceptance test: ffmpeg/ffprobe wrappers, picture and tone measurements. */
import { execFile, spawn } from "node:child_process";

const FFMPEG = process.env["AIVE_FFMPEG"] ?? "ffmpeg";
const FFPROBE = process.env["AIVE_FFPROBE"] ?? "ffprobe";

/** Runs ffmpeg and resolves with everything it wrote to stdout (raw pixels or PCM). Rejects on a non-zero exit. */
export function ffmpegBytes(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, ["-v", "error", "-nostdin", ...args, "-"], { stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`ffmpeg ${args.join(" ")} exited with ${code}: ${err.slice(-1500)}`))));
  });
}

/** Runs ffprobe with `args` and parses its JSON output. */
export function ffprobeJson<T>(args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE, ["-v", "error", "-of", "json", ...args], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`ffprobe ${args.join(" ")} failed: ${stderr}`));
      else resolve(JSON.parse(stdout) as T);
    });
  });
}

/** Decodes frame number `n` (0-based) of a video file to raw rgb24 at `width` x `height`. */
export function decodeOutputFrame(file: string, n: number, width: number, height: number): Promise<Buffer> {
  return ffmpegBytes(["-i", file, "-vf", `select=eq(n\\,${n}),scale=${width}:${height}:flags=bicubic`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo"]);
}

/**
 * Decodes the source frame shown at source time `t` with an accurate seek, scaled to `width` x `height`.
 * Seeking half a frame early makes ffmpeg return the frame whose timestamp is `t` even with float noise.
 */
export function decodeSourceFrame(file: string, t: number, width: number, height: number, fps: number): Promise<Buffer> {
  const ss = Math.max(0, t - 0.5 / fps);
  return ffmpegBytes(["-ss", ss.toFixed(6), "-i", file, "-frames:v", "1", "-vf", `scale=${width}:${height}:flags=bicubic`, "-pix_fmt", "rgb24", "-f", "rawvideo"]);
}

/** Decodes any picture file (PNG) to raw rgb24 at its own size. */
export function decodePicture(file: string): Promise<Buffer> {
  return ffmpegBytes(["-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo"]);
}

/** Decodes the audio of a file to mono signed 16-bit PCM at `rate` Hz. */
export async function decodeAudio(file: string, rate: number): Promise<Int16Array> {
  const buf = await ffmpegBytes(["-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le"]);
  return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength - (buf.byteLength % 2)));
}

/** Mean absolute difference per byte of two equally long buffers (0 = identical, 255 = opposite). */
export function meanAbsDiff(a: Buffer, b: Buffer): number {
  if (a.length !== b.length) throw new Error(`buffer sizes differ: ${a.length} vs ${b.length}`);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

/** Number of bits in the fixture's frame-index strip (see scripts/make-fixtures.mjs). */
export const ID_BITS = 20;

/**
 * Reads the binary frame index that scripts/make-fixtures.mjs draws along the top of every source frame
 * (20 blocks, most significant bit first, white = 1). Works at any size: it samples the middle of each block.
 */
export function readFrameId(rgb: Buffer, width: number, height: number): number {
  if (rgb.length !== width * height * 3) throw new Error("buffer size does not match width x height");
  const y = Math.floor((12 / 360) * height); // the strip is 24 of 360 rows high; read its middle
  let id = 0;
  for (let k = 0; k < ID_BITS; k++) {
    const x = Math.floor(((k + 0.5) / ID_BITS) * width);
    const white = rgb[(y * width + x) * 3 + 1]! > 128;
    id = id * 2 + (white ? 1 : 0);
  }
  return id;
}

/** Signal power of `samples` at frequency `hz` (Goertzel algorithm). */
export function goertzel(samples: Int16Array, rate: number, hz: number): number {
  const w = (2 * Math.PI * hz) / rate;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const s0 = samples[i]! + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

/** The candidate frequency with the most power in the samples of `[fromSec, toSec)`. */
export function dominantOf(pcm: Int16Array, rate: number, fromSec: number, toSec: number, candidates: number[]): number {
  const win = pcm.subarray(Math.floor(fromSec * rate), Math.floor(toSec * rate));
  let best = candidates[0]!;
  let bestPower = -1;
  for (const hz of candidates) {
    const p = goertzel(win, rate, hz);
    if (p > bestPower) {
      bestPower = p;
      best = hz;
    }
  }
  return best;
}

/** Frequency of a clean tone from rising zero crossings in `[fromSec, toSec)` (accurate to about 1 / window length). */
export function zeroCrossingHz(pcm: Int16Array, rate: number, fromSec: number, toSec: number): number {
  const win = pcm.subarray(Math.floor(fromSec * rate), Math.floor(toSec * rate));
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = 1; i < win.length; i++) {
    if (win[i - 1]! < 0 && win[i]! >= 0) {
      // linear interpolation gives the crossing position to a fraction of a sample
      const pos = i - 1 + -win[i - 1]! / (win[i]! - win[i - 1]!);
      if (first < 0) first = pos;
      last = pos;
      crossings++;
    }
  }
  return crossings < 2 ? 0 : ((crossings - 1) * rate) / (last - first);
}
