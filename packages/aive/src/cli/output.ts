/**
 * CLI output rules. Human mode: results on stdout, errors on stderr as `error:` and `hint:`.
 * `--json` mode: exactly one JSON document per run on stdout, `{ ok: true, data }` or
 * `{ ok: false, error: { code, message, hint, details } }`; everything else goes to stderr.
 *
 * Exit codes: 0 ok, 1 user error (AiveError), 2 validation errors, 3 unexpected error.
 */
import { isAiveError } from "../core/errors.ts";
import type { CommandResult } from "../core/plugin-api.ts";
import { VALIDATION_FAILED } from "../core/validate.ts";

/** Exit code for a thrown value: 2 for validation failures, 1 for other AiveErrors, 3 for anything else. */
export function exitCodeFor(err: unknown): number {
  if (!isAiveError(err)) return 3;
  return err.code === VALIDATION_FAILED ? 2 : 1;
}

/** Writes one line (or several) to a stream, adding the final newline. */
function writeLine(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** Prints a successful result: the JSON envelope with `--json`, otherwise the text (skipped when empty). */
export function printResult(result: CommandResult, json: boolean): void {
  if (json) writeLine(process.stdout, JSON.stringify({ ok: true, data: result.data ?? null }));
  else if (result.text !== "") writeLine(process.stdout, result.text);
}

/** Prints an error (JSON envelope on stdout, or `error:`/`hint:` on stderr) and returns the exit code. */
export function printError(err: unknown, json: boolean): number {
  const code = exitCodeFor(err);
  if (isAiveError(err)) {
    if (json) {
      const error = { code: err.code, message: err.message, hint: err.hint, details: err.details ?? null };
      writeLine(process.stdout, JSON.stringify({ ok: false, error }));
    } else {
      writeLine(process.stderr, `error: ${err.message}`);
      if (err.hint !== "") writeLine(process.stderr, `hint: ${err.hint}`);
    }
    return code;
  }
  const message = err instanceof Error ? err.message : String(err);
  const debug = process.env["AIVE_DEBUG"] === "1";
  const stack = debug && err instanceof Error && err.stack !== undefined ? err.stack : undefined;
  if (json) {
    const error = { code: "UNEXPECTED", message, hint: "This is a bug in aive. Re-run with AIVE_DEBUG=1 for details.", details: stack === undefined ? null : { stack } };
    writeLine(process.stdout, JSON.stringify({ ok: false, error }));
  } else {
    writeLine(process.stderr, `error: unexpected: ${message}`);
    writeLine(process.stderr, stack ?? "hint: this is a bug in aive; re-run with AIVE_DEBUG=1 for details.");
  }
  return code;
}

/** Progress on stderr, only when stderr is a terminal: one rewritten line; `null` clears it. */
export function progress(text: string | null): void {
  if (!process.stderr.isTTY) return;
  process.stderr.write(text === null ? "\r\x1b[K" : `\r${text.slice(0, 100)}\x1b[K`);
}

/** A log line on stderr (never stdout, so `--json` stays clean). */
export function log(line: string): void {
  writeLine(process.stderr, line);
}

/**
 * Progress for plugin work (`ctx.aive.progress(label, fraction)`): a rewritten line on a terminal (throttled to
 * about 10 updates a second), otherwise one plain stderr line per 10 % step and label, so a log shows how far long
 * work is. Never writes to stdout.
 */
export function pluginProgress(opts: { tty?: boolean; now?: () => number; write?: (text: string | null) => void; log?: (line: string) => void } = {}): (label: string, fraction: number) => void {
  const tty = opts.tty ?? process.stderr.isTTY === true;
  const now = opts.now ?? Date.now;
  const write = opts.write ?? progress;
  const out = opts.log ?? log;
  const lastStep = new Map<string, number>();
  let lastShown = -Infinity;
  return (label, fraction) => {
    const pct = Math.round(Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0)) * 100);
    if (tty) {
      const t = now();
      if (pct < 100 && t - lastShown < 100) return;
      lastShown = t;
      write(`${label} ${pct}%`);
      return;
    }
    const step = Math.floor(pct / 10);
    if (step === (lastStep.get(label) ?? -1)) return; // same step again; a step backwards (work restarted) is shown again
    lastStep.set(label, step);
    out(`${label} ${step * 10}%`);
  };
}
