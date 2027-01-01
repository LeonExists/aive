/**
 * Generic child-process runner behind `runFfmpeg` and `ctx.aive.process.run`: argument arrays only (never a shell),
 * line-by-line access to stdout and stderr, abort (SIGTERM, then SIGKILL) and an optional timeout.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AiveError } from "../core/errors.ts";

/** Number of trailing stderr lines kept in memory (3-hour jobs print a lot). */
const DEFAULT_TAIL_LINES = 50;
/** Longest partial line kept while waiting for its newline. */
const MAX_PENDING_CHARS = 16 * 1024;
/** Grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 3000;

/** Options for {@link runProcess}. */
export interface RunProcessOptions {
  /** Aborting stops the process (SIGTERM, then SIGKILL after 3 s) and rejects with PROCESS_ABORTED. */
  signal?: AbortSignal;
  cwd?: string;
  /** Environment for the child; default: this process's. */
  env?: NodeJS.ProcessEnv;
  /** Called for every stdout line (split on \r or \n, empty lines skipped). stdout is only piped when this is set. */
  onStdoutLine?(line: string): void;
  /**
   * Called with every raw stdout chunk (binary-safe, e.g. rawvideo frames). Works together with `onStdoutLine`; stdout is
   * piped when either is set. Backpressure: when it returns a Promise, the child's stdout is paused (so the child blocks on
   * a full pipe) until that promise settles.
   */
  onStdoutChunk?(chunk: Buffer): void | Promise<void>;
  /** Called for every stderr line, before any tail filtering. */
  onStderrLine?(line: string): void;
  /** Lines for which this returns true are left out of `stderrTail` (e.g. ffmpeg's status lines). */
  skipInTail?(line: string): boolean;
  /** Piped into the child's stdin. Without it stdin is closed. */
  stdin?: NodeJS.ReadableStream;
  /** Kill the process and reject with PROCESS_TIMEOUT after this many milliseconds. */
  timeoutMs?: number;
  /** How many stderr lines `stderrTail` keeps (default 50). */
  tailLines?: number;
}

/** What {@link runProcess} resolves with (also for a non-zero exit: the caller decides what that means). */
export interface RunProcessResult {
  /** Exit code; null when the process was killed by a signal. */
  code: number | null;
  /** The signal that killed it, if any. */
  signal?: string;
  /** Last lines of stderr, joined with \n. */
  stderrTail: string;
}

/** Tool name for messages: the file name without folders or `.exe`. */
function toolName(bin: string): string {
  return basename(bin).replace(/\.exe$/i, "");
}

/** Splits a stream into lines (\r and \n both end a line), calling `onLine` for each non-empty one. */
function lineSplitter(onLine: (line: string) => void): { write(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  return {
    write(chunk) {
      const parts = (pending + decoder.write(chunk)).split(/[\r\n]+/);
      pending = parts.pop() ?? "";
      for (const p of parts) if (p !== "") onLine(p);
      if (pending.length > MAX_PENDING_CHARS) {
        onLine(pending.slice(0, MAX_PENDING_CHARS));
        pending = "";
      }
    },
    end() {
      pending += decoder.end();
      if (pending !== "") onLine(pending);
      pending = "";
    },
  };
}

/**
 * Runs `bin` with `args` and resolves when it exits.
 * @throws AiveError TOOL_NOT_FOUND when the program cannot be started, PROCESS_ABORTED when `signal` fires (also
 *   when it already had), PROCESS_TIMEOUT when `timeoutMs` passes.
 */
export function runProcess(bin: string, args: string[], opts: RunProcessOptions = {}): Promise<RunProcessResult> {
  const name = toolName(bin);
  const tailMax = opts.tailLines ?? DEFAULT_TAIL_LINES;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new AiveError("PROCESS_ABORTED", `${name} was cancelled before it started.`, "Run the command again.", { tool: name }));
      return;
    }
    const child = spawn(bin, args, {
      stdio: [opts.stdin ? "pipe" : "ignore", opts.onStdoutLine || opts.onStdoutChunk ? "pipe" : "ignore", "pipe"],
      windowsHide: true,
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      ...(opts.env === undefined ? {} : { env: opts.env }),
    });
    const tail: string[] = [];
    let ending: "aborted" | "timeout" | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const stderr = lineSplitter((line) => {
      opts.onStderrLine?.(line);
      if (opts.skipInTail?.(line) === true) return;
      tail.push(line);
      if (tail.length > tailMax) tail.shift();
    });
    child.stderr?.on("data", (chunk: Buffer) => stderr.write(chunk));
    const stdout = lineSplitter((line) => opts.onStdoutLine?.(line));
    // stdout is read with read() rather than 'data' events: a 'data' listener cannot be paused reliably, while
    // not reading makes the pipe fill up and the child block, which is the backpressure onStdoutChunk's Promise asks for.
    const out = child.stdout;
    if (out) {
      let pumping = false;
      const pump = async (): Promise<void> => {
        if (pumping) return;
        pumping = true;
        try {
          for (let chunk = out.read() as Buffer | null; chunk !== null; chunk = out.read() as Buffer | null) {
            if (opts.onStdoutLine) stdout.write(chunk);
            const pending = opts.onStdoutChunk?.(chunk);
            if (pending instanceof Promise) await pending.catch(() => undefined);
          }
        } finally {
          pumping = false;
        }
      };
      out.on("readable", () => void pump());
    }

    const stop = (why: "aborted" | "timeout"): void => {
      if (ending !== undefined) return;
      ending = why;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };
    const onAbort = (): void => stop("aborted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => stop("timeout"), opts.timeoutMs);
      timeoutTimer.unref();
    }
    const cleanup = (): void => {
      clearTimeout(killTimer);
      clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    if (opts.stdin && child.stdin) {
      child.stdin.on("error", () => {}); // the program may close its end early (EPIPE); the exit code tells the story
      opts.stdin.pipe(child.stdin);
    }

    child.on("error", (err: NodeJS.ErrnoException) => {
      cleanup();
      if (err.code === "ENOENT") {
        reject(new AiveError("TOOL_NOT_FOUND", `${name} was not found (tried "${bin}").`,
          `Install it with scripts/dev-setup.sh (development; \`aive doctor\` checks what is missing), or set AIVE_${name.toUpperCase().replace(/-/g, "_")} to its full path.`, { tool: name, bin }));
      } else reject(err);
    });
    child.on("close", (code, sig) => {
      cleanup();
      stderr.end();
      stdout.end();
      if (ending === "aborted") reject(new AiveError("PROCESS_ABORTED", `${name} was cancelled.`, "Run the command again.", { tool: name, args }));
      else if (ending === "timeout") reject(new AiveError("PROCESS_TIMEOUT", `${name} did not finish in ${(opts.timeoutMs ?? 0) / 1000} s and was stopped.`, "Try again, or with a smaller input.", { tool: name, args }));
      else resolve({ code, ...(sig ? { signal: sig } : {}), stderrTail: tail.join("\n") });
    });
  });
}
