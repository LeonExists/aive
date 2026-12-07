import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Options for {@link makeTestVideo}. */
export interface TestVideoOptions {
  /** Duration in seconds. */
  seconds: number;
  /** Frame width in pixels (default 320). */
  width?: number;
  /** Frame height in pixels (default 240). */
  height?: number;
  /** Nominal frame rate (default 30). */
  fps?: number;
  /** Include a 440 Hz sine AAC audio track (default true). */
  audio?: boolean;
  /** Produce a genuinely variable-frame-rate file by dropping frames non-uniformly (default false). */
  vfr?: boolean;
}

/** Root for temp files: `$AIVE_DEV_ROOT/.dev/tmp` (set by scripts/env.sh), else the OS temp dir. */
function tmpRoot(): string {
  const devRoot = process.env["AIVE_DEV_ROOT"];
  return devRoot ? join(devRoot, ".dev", "tmp") : tmpdir();
}

/** Creates a fresh unique directory under the temp root and returns its path. Caller removes it. */
export async function makeTempDir(prefix: string): Promise<string> {
  const root = tmpRoot();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}

function runFfmpeg(args: string[]): Promise<void> {
  const bin = process.env["AIVE_FFMPEG"] ?? "ffmpeg";
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${stderr.slice(-2000)}`)),
    );
  });
}

/**
 * Generates (or reuses) a tiny H.264/AAC MP4 under `$TMPDIR/aive-test-media/`, cached by parameters.
 * Video is ffmpeg's `testsrc` pattern (draws a frame counter); audio is a sine tone.
 * With `vfr: true`, frames are dropped non-uniformly so `r_frame_rate` and `avg_frame_rate` differ.
 * @returns absolute path of the MP4 file.
 */
export function makeTestVideo(opts: TestVideoOptions): Promise<string> {
  const cacheKey = JSON.stringify([tmpRoot(), opts.seconds, opts.width, opts.height, opts.fps, opts.audio, opts.vfr]);
  let pending = inFlight.get(cacheKey);
  if (!pending) {
    pending = buildTestVideo(opts).finally(() => inFlight.delete(cacheKey));
    inFlight.set(cacheKey, pending);
  }
  return pending;
}

/** Concurrent identical makeTestVideo calls share one build. */
const inFlight = new Map<string, Promise<string>>();

async function buildTestVideo(opts: TestVideoOptions): Promise<string> {
  const { seconds, width = 320, height = 240, fps = 30, audio = true, vfr = false } = opts;
  const key = createHash("sha256")
    .update(JSON.stringify({ seconds, width, height, fps, audio, vfr, v: 1 }))
    .digest("hex")
    .slice(0, 16);
  const dir = join(tmpRoot(), "aive-test-media");
  const out = join(dir, `test-${seconds}s-${width}x${height}-${fps}fps${audio ? "-a" : ""}${vfr ? "-vfr" : ""}-${key}.mp4`);
  try {
    await access(out);
    return out;
  } catch {
    // not cached yet
  }
  await mkdir(dir, { recursive: true });
  const partial = `${out}.${randomUUID()}.part.mp4`;

  const args = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=${fps}:duration=${seconds}`];
  if (audio) args.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`);
  if (vfr) {
    // Drop every 5th frame and every 7th (offset 3): uneven gaps, original timestamps kept.
    args.push("-vf", "select='not(eq(mod(n\\,5)\\,0))*not(eq(mod(n\\,7)\\,3))'", "-fps_mode", "vfr");
  }
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (audio) args.push("-c:a", "aac", "-b:a", "64k");
  else args.push("-an");
  args.push("-movflags", "+faststart", "-t", String(seconds), partial);

  try {
    await runFfmpeg(args);
    await rename(partial, out);
  } finally {
    await rm(partial, { force: true });
  }
  return out;
}
