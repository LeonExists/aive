/**
 * Test media and checks for the render pipeline: videos whose frames show their own number (the
 * pattern of helpers/frame-media.ts, so `frameNumber` reads them) with a sine tone of a chosen
 * frequency, plus PCM / frame decoding of rendered files.
 */
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { planLayer } from "../../src/compositor/geometry.ts";
import { openVideoReader } from "../../src/compositor/reader.ts";
import { probe } from "../../src/engine/probe.ts";
import { run } from "../helpers/frame-media.ts";

/** Options for {@link makeToneVideo}. */
export interface ToneVideoOptions {
  frames: number;
  /** Frame rate, ffmpeg rational (default "30"). */
  fps?: string;
  /** Sine frequency in Hz; 0 = no audio stream. */
  hz: number;
  /** Coded size (default 64x36). */
  width?: number;
  height?: number;
  /** Audio sample rate (default 44100, so the mixer has to resample). */
  sampleRate?: number;
  /** Mono audio instead of stereo. */
  mono?: boolean;
  /** Start the video stream this many seconds into the container (its start_time). */
  videoOffset?: number;
  /** Start the audio stream this many seconds into the container. */
  audioOffset?: number;
  /** Silence before the tone starts, inside the audio stream. */
  toneDelay?: number;
}

const ffmpegBin = (): string => process.env["AIVE_FFMPEG"] ?? "ffmpeg";
const ffprobeBin = (): string => process.env["AIVE_FFPROBE"] ?? "ffprobe";

function mediaDir(): string {
  const devRoot = process.env["AIVE_DEV_ROOT"];
  return join(devRoot ? join(devRoot, ".dev", "tmp") : (process.env["TMPDIR"] ?? "."), "aive-test-media");
}

const inFlight = new Map<string, Promise<string>>();

/** A coded-frame video (lossless H.264, GOP 25) with a sine tone of `hz` (AAC), cached by parameters. */
export function makeToneVideo(o: ToneVideoOptions): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify({ ...o, v: 3 })).digest("hex").slice(0, 16);
  let pending = inFlight.get(key);
  if (!pending) {
    pending = build(o, key);
    inFlight.set(key, pending);
    pending.catch(() => inFlight.delete(key));
  }
  return pending;
}

async function build(o: ToneVideoOptions, key: string): Promise<string> {
  const dir = mediaDir();
  const out = join(dir, `tone-${o.hz}-${key}.mp4`);
  try {
    await access(out);
    return out;
  } catch {
    // build it
  }
  await mkdir(dir, { recursive: true });
  const part = join(dir, `tone-${key}.${randomUUID()}.part.mp4`);
  const fps = o.fps ?? "30";
  const w = o.width ?? 64;
  const h = o.height ?? 36;
  const level = (expr: string): string => `20+4*mod(${expr}\\,50)`;
  const code = `if(lt(X\\,W/2)\\,${level("N")}\\,${level("floor(N/50)")})`;
  const seconds = (o.frames * Number(fps.split("/")[1] ?? 1)) / Number(fps.split("/")[0]);
  const offset = (s: number | undefined): string[] => (s ? ["-itsoffset", String(s)] : []);
  const args = ["-hide_banner", "-loglevel", "error", "-y", ...offset(o.videoOffset), "-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:r=${fps},format=yuv420p,geq=lum='${code}':cb=128:cr=128`];
  const delay = o.toneDelay ? `,adelay=${Math.round(o.toneDelay * 1000)}:all=1` : "";
  if (o.hz > 0) args.push(...offset(o.audioOffset), "-f", "lavfi", "-i", `sine=frequency=${o.hz}:sample_rate=${o.sampleRate ?? 44100}${delay}`);
  args.push("-map", "0:v", ...(o.hz > 0 ? ["-map", "1:a"] : []), "-frames:v", String(o.frames));
  args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "25", "-keyint_min", "25", "-sc_threshold", "0", "-preset", "ultrafast", "-qp", "0");
  if (o.hz > 0) args.push("-c:a", "aac", "-b:a", "128k", ...(o.mono ? ["-ac", "1"] : ["-af", "pan=stereo|c0=c0|c1=c0"]), "-t", (seconds + Math.max(o.videoOffset ?? 0, o.audioOffset ?? 0)).toFixed(6));
  args.push("-movflags", "+faststart", part);
  try {
    await run(ffmpegBin(), args);
    await rename(part, out);
  } finally {
    await rm(part, { force: true });
  }
  return out;
}

/** Number of video frames of a file, decoded (`ffprobe -count_frames`). */
export async function countFrames(file: string): Promise<number> {
  const out = await run(ffprobeBin(), ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", file]);
  return Number(out.trim());
}

/** ffprobe stream facts of a file. */
export async function streams(file: string): Promise<Array<Record<string, string | number>>> {
  const out = await run(ffprobeBin(), ["-v", "error", "-show_entries", "stream=index,codec_type,codec_name,codec_tag_string,duration,start_time,sample_rate,channels,color_space,color_range,color_transfer,color_primaries,width,height,r_frame_rate", "-of", "json", file]);
  return (JSON.parse(out) as { streams: Array<Record<string, string | number>> }).streams;
}

/** Decodes the first audio stream to mono float PCM at 48 kHz (left channel). */
export async function decodeAudio(file: string, channel = 0): Promise<Float32Array> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-i", file, "-map", "0:a:0", "-af", `pan=mono|c0=c${channel}`, "-ar", "48000", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg exited with ${code}: ${err}`));
      const b = Buffer.concat(chunks);
      resolve(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)));
    });
  });
}

/** Hann-windowed Goertzel power of frequency `hz` in samples [from, from + n) of 48 kHz PCM: amplitude² / 4 for a pure tone. */
export function tonePower(pcm: Float32Array, hz: number, from: number, n: number): number {
  const w = (2 * Math.PI * hz) / 48000;
  const c = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  let gain = 0;
  const a = Math.round(from);
  for (let k = 0; k < n && a + k < pcm.length; k++) {
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / (n - 1));
    gain += win;
    const s0 = pcm[a + k]! * win + c * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return gain > 0 ? (s1 * s1 + s2 * s2 - c * s1 * s2) / (gain * gain) : 0;
}

/** RMS of samples [from, from + n). */
export function rms(pcm: Float32Array, from: number, n: number): number {
  let sum = 0;
  const a = Math.round(from);
  for (let i = a; i < a + n; i++) sum += pcm[i]! ** 2;
  return Math.sqrt(sum / n);
}

/** Decodes `frames` frames of a rendered file at full size to RGBA with the reader (BT.709 limited → full RGB). */
export async function decodeFrames(file: string, width: number, height: number, fps: number, frames: number): Promise<Buffer[]> {
  const info = await probe(file, { fingerprint: "x" });
  const plan = planLayer({ width, height }, undefined, { width, height })!;
  const out: Buffer[] = [];
  const src = { path: file, stream: info.videoStream ?? 0, startTime: info.startTime ?? 0, colorMatrix: "bt709", origin: 0, index: 0, frames, fps, plan };
  for await (const f of openVideoReader(src)) out.push(f);
  return out;
}

/** Mean absolute difference of the RGB channels of two RGBA frames. */
export function meanDiff(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
  return sum / ((a.length / 4) * 3);
}

/**
 * An audio-only Matroska file (48 kHz mono PCM, 440 Hz, 2 s) whose timestamps jump forward by
 * 64 ms at the first 1024-sample frame starting at or after 0.5 s (0.512 s): a dropout of 64 ms.
 */
export async function makeGapAudio(): Promise<string> {
  const dir = mediaDir();
  const out = join(dir, "gap-440-64ms-v1.mkv");
  try {
    await access(out);
    return out;
  } catch {
    // build it
  }
  await mkdir(dir, { recursive: true });
  const part = join(dir, `gap-${randomUUID()}.part.mkv`);
  try {
    await run(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
      "sine=frequency=440:sample_rate=48000:duration=2:samples_per_frame=1024,asetpts='PTS+if(gte(T\\,0.5)\\,0.064/TB\\,0)'",
      "-c:a", "pcm_s16le", part]);
    await rename(part, out);
  } finally {
    await rm(part, { force: true });
  }
  return out;
}
