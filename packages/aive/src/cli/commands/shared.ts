/**
 * Types and helpers shared by the core commands.
 */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { saveManualEdit } from "../../core/describe-edit.ts";
export { saveManualEdit };
import { findProjectDir } from "../../core/paths.ts";
import type { CommandResult } from "../../core/plugin-api.ts";
import { readProject, readProjectRaw } from "../../core/project.ts";
import type { Settings, SettingDef } from "../../core/settings.ts";
import type { Issue, Project } from "../../core/types.ts";
import { formatIssues, validateProject, validationError, type PluginValidator } from "../../core/validate.ts";
export { validationError };
import type { PluginHost } from "../../plugins/host.ts";

/** One line of `aive help`: a core or plugin command. */
export interface CommandInfo {
  name: string;
  summary: string;
  usage: string;
  /** "core", "plugin" or "later" (placeholder for a later phase). */
  kind: "core" | "plugin" | "later";
}

/** What every core command gets. */
export interface CliContext {
  /** Directory the CLI was started in. */
  cwd: string;
  /** Where project lookup starts: `--project-dir`, else `cwd`. */
  startDir: string;
  /** The project found from `startDir` (walking up), if any. */
  projectDir?: string;
  /** `--json` was given. */
  json: boolean;
  /** The loaded plugins. */
  host: PluginHost;
  /** Merged settings (loaded on first use; throws when a settings file is invalid). */
  settings(): Settings;
  /** Setting definitions contributed by enabled plugins. */
  extraDefs(): SettingDef[];
  /** Every command the CLI knows (core, plugin, later-phase), for `aive help`. */
  allCommands(): CommandInfo[];
  /** Writes a line to stderr (stdout stays clean for `--json`). */
  log(line: string): void;
  /** Shows progress on stderr when it is a terminal; `null` clears it. */
  progress(text: string | null): void;
  /** Prints a result right now (used by commands that keep running, like `preview`). */
  emit(result: CommandResult): void;
}

/** A core command. `run` returns null when it already printed its result with `ctx.emit`. */
export interface CoreCommand {
  name: string;
  summary: string;
  usage: string;
  run(args: string[], ctx: CliContext): Promise<CommandResult | null>;
}

/** The project folder, or the PROJECT_NOT_FOUND error telling the user how to get one. */
export function requireProject(ctx: CliContext): string {
  return ctx.projectDir ?? findProjectDir(ctx.startDir);
}

/** `1 error`, `2 warnings`. */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** Options for `validateProject`: the enabled plugins' validators, and the installed-but-disabled plugin names (for the hint). */
export function validationOpts(ctx: CliContext): { plugins: PluginValidator[]; disabledPlugins: string[] } {
  return { plugins: ctx.host.validators(), disabledPlugins: ctx.host.plugins.filter((p) => p.state === "disabled").map((p) => p.name) };
}

/** A project ready to act on: validated (when asked), with unsaved manual edits already saved as a version. */
export interface PreparedProject {
  dir: string;
  project: Project;
  /** Validation warnings (empty when not validated). */
  warnings: Issue[];
  /** Number of the version saved for a manual edit of the project file, or null when it was unchanged. */
  manualEditVersion: number | null;
}

/**
 * The common start of commands that act on the project: finds the project, loads settings first (so a malformed
 * settings file is reported as itself, not as a failing plugin), validates it (throws {@link validationError};
 * `validate: false` only migrates), and only then saves a manual edit as a version, so an invalid file never becomes one.
 */
export async function prepareProject(ctx: CliContext, opts: { why?: string; validate: boolean }): Promise<PreparedProject> {
  const dir = requireProject(ctx);
  ctx.settings();
  let project: Project;
  let warnings: Issue[] = [];
  if (opts.validate) {
    const result = await validateProject(await readProjectRaw(dir), validationOpts(ctx));
    if (!result.ok || result.project === undefined) throw validationError(result.errors, result.warnings);
    project = result.project;
    warnings = result.warnings;
    if (warnings.length > 0) ctx.log(formatIssues(warnings));
  } else {
    project = await readProject(dir);
  }
  const saved = await saveManualEdit(dir, undefined, opts.why);
  return { dir, project, warnings, manualEditVersion: saved?.n ?? null };
}

/** How to show `file` to the user: relative when the CLI runs in the project folder and the file is inside it, else absolute. */
export function displayPath(ctx: CliContext, projectDir: string, file: string): string {
  const abs = path.resolve(file);
  if (path.resolve(ctx.cwd) !== path.resolve(projectDir)) return abs;
  const rel = path.relative(projectDir, abs);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? abs : rel;
}

/** Text of a setting value for humans: arrays as comma lists. */
export function formatValue(value: unknown): string {
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/**
 * Runs `fn` with an AbortSignal that fires on Ctrl+C / termination (SIGINT, SIGTERM, and SIGBREAK on Windows), so
 * long jobs stop their child processes and remove temp files instead of dying mid-write. The first signal aborts and
 * says so on stderr; a second one (the user is impatient, or work ignores the signal) exits at once with code 130.
 * The handlers are removed when `fn` settles. `opts.exit` / `opts.log` exist for tests.
 */
export async function withAbortOnSignals<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  opts: { exit?: (code: number) => void; log?: (line: string) => void } = {},
): Promise<T> {
  const stop = new AbortController();
  const exit = opts.exit ?? ((code: number): void => process.exit(code));
  const say = opts.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const onSignal = (): void => {
    if (stop.signal.aborted) {
      exit(130);
      return;
    }
    stop.abort();
    say("Stopping… press Ctrl+C again to force quit.");
  };
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? ["SIGBREAK" as const] : [])];
  for (const s of signals) process.on(s, onSignal);
  try {
    return await fn(stop.signal);
  } finally {
    for (const s of signals) process.off(s, onSignal);
  }
}
