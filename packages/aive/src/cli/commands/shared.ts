/**
 * Types and helpers shared by the core commands.
 */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { findProjectDir } from "../../core/paths.ts";
import type { CommandResult } from "../../core/plugin-api.ts";
import { readProject, readProjectRaw } from "../../core/project.ts";
import type { Settings, SettingDef } from "../../core/settings.ts";
import type { Issue, Project } from "../../core/types.ts";
import { formatIssues, validateProject } from "../../core/validate.ts";
import { saveVersion, type Version } from "../../core/versions.ts";
import type { PluginHost } from "../../plugins/host.ts";
import { VALIDATION_FAILED } from "../output.ts";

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

/** The validation failure error (exit code 2): message lists every issue in the same format as `aive validate`. */
export function validationError(errors: Issue[], warnings: Issue[]): AiveError {
  const summary = `The project has ${plural(errors.length, "error")}${warnings.length > 0 ? ` and ${plural(warnings.length, "warning")}` : ""}.`;
  return new AiveError(
    VALIDATION_FAILED,
    `${summary}\n\n${formatIssues([...errors, ...warnings])}`,
    "Fix the problems in project.aive.json (each one says how), then run `aive validate` again.",
    { errors, warnings },
  );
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
    const result = await validateProject(await readProjectRaw(dir), { plugins: ctx.host.validators() });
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

/** Saves a version when the project file was edited by hand since the last one (null when unchanged). */
export function saveManualEdit(dir: string, message = "Manual edit of project file", why?: string): Promise<Version | null> {
  return saveVersion(dir, { message, ...(why === undefined ? {} : { why }), source: "auto" });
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
