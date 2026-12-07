/**
 * Argument parsing for CLI commands: a thin wrapper over `node:util` parseArgs that turns
 * its TypeErrors into `AiveError("USAGE")` carrying the command's usage line.
 */
import { parseArgs } from "node:util";
import { AiveError } from "../core/errors.ts";

/** One option of a command. */
export interface OptionSpec {
  type: "string" | "boolean";
  short?: string;
}

/** Parsed command line: option values by long name, plus positional arguments. */
export interface ParsedArgs {
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
}

/** A USAGE error that shows the command's usage text as its hint. */
export function usageError(message: string, usage: string): AiveError {
  return new AiveError("USAGE", message, `Usage:\n${usage}`);
}

/**
 * Parses `args` against `options`. Unknown options, missing option values and a wrong number of
 * positionals (`min`/`max`, default none) throw USAGE errors that show `usage`.
 */
export function parseCommandArgs(
  args: string[],
  options: Record<string, OptionSpec>,
  usage: string,
  positionals: { min?: number; max?: number } = {},
): ParsedArgs {
  let parsed: ParsedArgs;
  try {
    const result = parseArgs({ args, options, allowPositionals: true, strict: true });
    parsed = { values: result.values as ParsedArgs["values"], positionals: result.positionals };
  } catch (err) {
    if (err instanceof TypeError && String((err as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS")) {
      throw usageError(err.message.split("\n")[0]!, usage);
    }
    throw err;
  }
  const { min = 0, max = 0 } = positionals;
  const n = parsed.positionals.length;
  if (n < min) throw usageError(min === 1 ? "A required argument is missing." : `Expected at least ${min} arguments, got ${n}.`, usage);
  if (n > max) throw usageError(`Unexpected argument "${parsed.positionals[max]}".`, usage);
  return parsed;
}

/** The string value of an option, or undefined. */
export function stringOption(parsed: ParsedArgs, key: string): string | undefined {
  const v = parsed.values[key];
  return typeof v === "string" ? v : undefined;
}

/** True when a boolean flag was given. */
export function flag(parsed: ParsedArgs, key: string): boolean {
  return parsed.values[key] === true;
}

/** A number option (any finite number, or a whole number with `integer`); undefined when absent. Throws USAGE otherwise. */
export function numberOption(parsed: ParsedArgs, key: string, usage: string, opts: { integer?: boolean; min?: number } = {}): number | undefined {
  const raw = stringOption(parsed, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  const ok = raw.trim() !== "" && Number.isFinite(n) && (!opts.integer || Number.isInteger(n)) && (opts.min === undefined || n >= opts.min);
  if (!ok) {
    const kind = opts.integer ? "a whole number" : "a number";
    throw usageError(`--${key} must be ${kind}${opts.min === undefined ? "" : ` of at least ${opts.min}`}, got "${raw}".`, usage);
  }
  return n;
}
