/**
 * Error type for problems the user or Claude can act on.
 * The CLI prints `message` and `hint`; with `--json` it prints all fields.
 */
export class AiveError extends Error {
  /** Stable machine-readable code, e.g. "PROJECT_NOT_FOUND". */
  readonly code: string;
  /** What to do next, in one sentence. */
  readonly hint: string;
  /** Optional structured details (paths, values). */
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, hint: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "AiveError";
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

/** Type guard for {@link AiveError}. */
export function isAiveError(err: unknown): err is AiveError {
  return err instanceof AiveError;
}
