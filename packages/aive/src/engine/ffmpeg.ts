import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AiveError } from "../core/errors.ts";
import { globalPaths } from "../core/paths.ts";

/** Number of trailing stderr lines kept in memory (3-hour jobs print a lot). */
const STDERR_TAIL_LINES = 50;

/** Longest partial stderr line kept while waiting for its newline. */
const MAX_PENDING_CHARS = 16 * 1024;
/** Grace period between SIGTERM and SIGKILL when aborting. */
const KILL_GRACE_MS = 3000;

/** `name` with `.exe` appended on Windows. */
function exe(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

/**
 * Finds the ffmpeg and ffprobe executables. Order per tool: environment variable
 * (`AIVE_FFMPEG` / `AIVE_FFPROBE`), then `<aiveHome>/bin/<tool>[.exe]` if it exists,
 * then the bare name (resolved through PATH by the OS).
 */
export function resolveBinaries(): { ffmpeg: string; ffprobe: string } {
  const pick = (envVar: string, tool: string): string => {
    const fromEnv = process.env[envVar];
    if (fromEnv) return fromEnv;
    const local = join(globalPaths().bin, exe(tool));
    return existsSync(local) ? local : exe(tool);
  };
  return { ffmpeg: pick("AIVE_FFMPEG", "ffmpeg"), ffprobe: pick("AIVE_FFPROBE", "ffprobe") };
}

/** Options for {@link runFfmpeg}. */
export interface RunFfmpegOptions {
  /** Called with the encoded position in seconds, parsed from ffmpeg's `time=` status lines. */
  onProgress?(seconds: number): void;
  /** Aborting stops ffmpeg (SIGTERM, then SIGKILL after 3 s) and rejects with FFMPEG_ABORTED. */
  signal?: AbortSignal;
  /** Piped into ffmpeg's stdin (use `-i pipe:0`). Without it ffmpeg runs with `-nostdin`. */
  stdin?: NodeJS.ReadableStream;
}

/** Parses the position (seconds) out of an ffmpeg status line such as `time=00:01:02.50`. */
export function parseProgressSeconds(line: string): number | undefined {
  const m = /time=(-?)(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line);
  if (!m) return undefined;
  const seconds = Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
  return m[1] ? -seconds : seconds;
}

/** True for ffmpeg's periodic `frame=… time=…` status lines (not kept in the stderr tail). */
function isStatusLine(line: string): boolean {
  return /^\s*(frame|size)=/.test(line) && line.includes("time=");
}

/**
 * Runs ffmpeg with an argument array (never through a shell). `-hide_banner` and
 * `-nostdin` (unless `opts.stdin` is given) are prepended.
 * @returns the last ~50 lines of stderr (status lines excluded).
 * @throws AiveError FFMPEG_FAILED on a non-zero exit (details: `args`, `stderrTail`),
 *   FFMPEG_ABORTED when `opts.signal` fires, FFMPEG_NOT_FOUND when the binary cannot be started.
 */
export function runFfmpeg(args: string[], opts: RunFfmpegOptions = {}): Promise<{ stderr: string }> {
  const { ffmpeg } = resolveBinaries();
  const fullArgs = ["-hide_banner", ...(opts.stdin ? [] : ["-nostdin"]), ...args];
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new AiveError("FFMPEG_ABORTED", "ffmpeg was cancelled before it started.", "Run the command again."));
      return;
    }
    const child = spawn(ffmpeg, fullArgs, {
      stdio: [opts.stdin ? "pipe" : "ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const tail: string[] = [];
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onLine = (line: string): void => {
      if (line === "") return;
      const secs = parseProgressSeconds(line);
      if (secs !== undefined) opts.onProgress?.(secs);
      if (isStatusLine(line)) return;
      tail.push(line);
      if (tail.length > STDERR_TAIL_LINES) tail.shift();
    };
    child.stderr?.on("data", (chunk: Buffer) => {
      const parts = (pending + decoder.write(chunk)).split(/[\r\n]+/);
      pending = parts.pop() ?? "";
      parts.forEach(onLine);
      if (pending.length > MAX_PENDING_CHARS) {
        onLine(pending.slice(0, MAX_PENDING_CHARS));
        pending = "";
      }
    });

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    if (opts.stdin && child.stdin) {
      child.stdin.on("error", () => {}); // ffmpeg may close its end early (EPIPE); the exit code tells the story
      opts.stdin.pipe(child.stdin);
    }

    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err.code === "ENOENT") {
        reject(new AiveError("FFMPEG_NOT_FOUND", `ffmpeg was not found (tried "${ffmpeg}").`,
          "Install ffmpeg, put it on PATH, or set AIVE_FFMPEG to its full path.", { ffmpeg }));
      } else reject(err);
    });
    child.on("close", (code, sig) => {
      clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      pending += decoder.end();
      if (pending) onLine(pending);
      const stderr = tail.join("\n");
      if (aborted) {
        reject(new AiveError("FFMPEG_ABORTED", "ffmpeg was cancelled.", "Run the command again.", { args: fullArgs }));
      } else if (code === 0) {
        resolve({ stderr });
      } else {
        reject(new AiveError("FFMPEG_FAILED", sig ? `ffmpeg was killed by signal ${sig}.` : `ffmpeg exited with code ${code}.`,
          "Check the ffmpeg output in details.stderrTail; the input file may be damaged or an option unsupported.",
          { args: fullArgs, stderrTail: stderr, ...(sig ? { signal: sig } : {}) }));
      }
    });
  });
}

/**
 * Runs ffprobe with `-print_format json -v error` plus `args` and returns the parsed JSON.
 * @throws AiveError FFPROBE_FAILED on a non-zero exit or unparsable output, FFMPEG_NOT_FOUND if missing.
 */
export function runFfprobeJson(args: string[]): Promise<unknown> {
  const { ffprobe } = resolveBinaries();
  const fullArgs = ["-hide_banner", "-v", "error", "-print_format", "json", ...args];
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobe, fullArgs, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => {
      err = (err + d.toString("utf8")).slice(-4000);
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") {
        reject(new AiveError("FFMPEG_NOT_FOUND", `ffprobe was not found (tried "${ffprobe}").`,
          "Install ffmpeg (includes ffprobe), put it on PATH, or set AIVE_FFPROBE to its full path.", { ffprobe }));
      } else reject(e);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new AiveError("FFPROBE_FAILED", `ffprobe exited with code ${code}.`,
          "The file may be damaged or not a media file.", { args: fullArgs, stderr: err.trim() }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(out).toString("utf8")));
      } catch {
        reject(new AiveError("FFPROBE_FAILED", "ffprobe produced output that is not valid JSON.",
          "Update ffmpeg, or check the file.", { args: fullArgs, stderr: err.trim() }));
      }
    });
  });
}
