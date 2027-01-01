import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AiveError } from "../core/errors.ts";
import { globalPaths } from "../core/paths.ts";
import { runProcess } from "./process.ts";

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
  /** Every stderr line (status lines included), before the tail filtering. */
  onStderrLine?(line: string): void;
  /** Every stdout line. stdout is only piped when this is set (e.g. with `-f … pipe:1` text output). */
  onStdoutLine?(line: string): void;
  /** Every raw stdout chunk, for binary output such as `-f rawvideo pipe:1`. stdout is only piped when this or `onStdoutLine` is set. A returned Promise pauses stdout until it settles (backpressure). */
  onStdoutChunk?(chunk: Buffer): void | Promise<void>;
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
export async function runFfmpeg(args: string[], opts: RunFfmpegOptions = {}): Promise<{ stderr: string }> {
  const { ffmpeg } = resolveBinaries();
  const fullArgs = ["-hide_banner", ...(opts.stdin ? [] : ["-nostdin"]), ...args];
  let result;
  try {
    result = await runProcess(ffmpeg, fullArgs, {
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
      ...(opts.onStdoutLine === undefined ? {} : { onStdoutLine: opts.onStdoutLine }),
      ...(opts.onStdoutChunk === undefined ? {} : { onStdoutChunk: opts.onStdoutChunk }),
      skipInTail: isStatusLine,
      onStderrLine: (line) => {
        opts.onStderrLine?.(line);
        const secs = parseProgressSeconds(line);
        if (secs !== undefined) opts.onProgress?.(secs);
      },
    });
  } catch (err) {
    if (!(err instanceof AiveError)) throw err;
    if (err.code === "TOOL_NOT_FOUND") {
      throw new AiveError("FFMPEG_NOT_FOUND", `ffmpeg was not found (tried "${ffmpeg}").`,
        "Install ffmpeg, put it on PATH, or set AIVE_FFMPEG to its full path.", { ffmpeg });
    }
    if (err.code === "PROCESS_ABORTED") {
      throw new AiveError("FFMPEG_ABORTED", opts.signal?.aborted && err.message.includes("before it started") ? "ffmpeg was cancelled before it started." : "ffmpeg was cancelled.", "Run the command again.", { args: fullArgs });
    }
    throw err;
  }
  if (result.code === 0) return { stderr: result.stderrTail };
  throw new AiveError("FFMPEG_FAILED", result.signal ? `ffmpeg was killed by signal ${result.signal}.` : `ffmpeg exited with code ${result.code}.`,
    "Check the ffmpeg output in details.stderrTail; the input file may be damaged or an option unsupported.",
    { args: fullArgs, stderrTail: result.stderrTail, ...(result.signal ? { signal: result.signal } : {}) });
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
