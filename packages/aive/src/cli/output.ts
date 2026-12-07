/**
 * CLI output rules. Human mode: results on stdout, errors on stderr as `error:` and `hint:`.
 * `--json` mode: exactly one JSON document per run on stdout, `{ ok: true, data }` or
 * `{ ok: false, error: { code, message, hint, details } }`; everything else goes to stderr.
 *
 * Exit codes: 0 ok, 1 user error (AiveError), 2 validation errors, 3 unexpected error.
 */
import { isAiveError } from "../core/errors.ts";
import type { CommandResult } from "../core/plugin-api.ts";

/** Error code of a project that failed validation (maps to exit code 2). */
export const VALIDATION_FAILED = "VALIDATION_FAILED";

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
