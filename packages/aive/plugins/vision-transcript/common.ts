/**
 * Small helpers shared by the `vision` and `transcript` commands: argument parsing, opening the project (and the edit),
 * finding media, time text. Core is reached only through `ctx.aive`.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import type { AiveSdk, PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaRef, Project } from "../../src/core/types.ts";

/** A usage error (code USAGE) whose hint is the command's usage text. */
export const usageError = (a: AiveSdk, message: string, usage: string): Error => a.error("USAGE", message, `Usage:\n${usage}`);

/** Parses arguments, turning parseArgs failures into usage errors. */
export function parse<T extends Record<string, { type: "string" | "boolean" }>>(a: AiveSdk, args: string[], options: T, usage: string): { values: Record<keyof T, string | boolean | undefined>; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options });
    return { values: values as unknown as Record<keyof T, string | boolean | undefined>, positionals };
  } catch (err) {
    if (err instanceof TypeError && String((err as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS")) throw usageError(a, err.message, usage);
    throw err;
  }
}

/** The open project: its folder and document. */
export async function openProject(ctx: PluginContext): Promise<{ dir: string; project: Project }> {
  const dir = projectDir(ctx);
  return { dir, project: await ctx.aive.project.read(dir) };
}

/** The project folder, or PROJECT_NOT_FOUND. */
export function projectDir(ctx: PluginContext): string {
  const dir = ctx.projectDir;
  if (dir === undefined) throw ctx.aive.error("PROJECT_NOT_FOUND", "No project is open.", "Run the command from inside a project folder, or create one with `aive new <name>`.");
  return dir;
}

/** The edited project as Claude sees it: the document and the version label. */
export interface OpenEdit {
  dir: string;
  project: Project;
  /** Number of the latest saved version (0 when there is none). */
  version: number;
  /** True when the project file has edits that are not saved as a version (read-only views only). */
  unsaved: boolean;
  /** With `save`: the version the unsaved manual edits were saved as just now, else null. */
  manualEditVersion: number | null;
}

/**
 * Opens the edited project. With `save` (pictures of the edit) the file must validate and unsaved manual edits become
 * their own version first, exactly like `aive frames`; without it nothing is written and unsaved edits are only noted.
 * @throws AiveError VALIDATION_FAILED (with `save`), PROJECT_NOT_FOUND.
 */
export async function openEdit(ctx: PluginContext, save: boolean): Promise<OpenEdit> {
  const a = ctx.aive;
  const dir = projectDir(ctx);
  let project: Project;
  let unsaved = false;
  let manualEditVersion: number | null = null;
  if (save) {
    const result = await a.project.validate(await a.project.readRaw(dir));
    if (!result.ok) throw a.project.validationError(result.errors, result.warnings);
    manualEditVersion = await a.project.saveManualEdit(dir);
    project = result.project ?? (await a.project.read(dir));
  } else {
    project = await a.project.read(dir);
    unsaved = await a.project.isDirty(dir);
  }
  return { dir, project, version: (await a.project.currentVersion(dir))?.n ?? 0, unsaved, manualEditVersion };
}

/** Media id for a command argument: an id (`m1`) or the file name / path of an imported file. */
export function findMedia(a: AiveSdk, project: Project, arg: string): string {
  if (Object.hasOwn(project.media, arg)) return arg;
  const byPath = Object.entries(project.media).filter(([, ref]) => ref.path === arg || path.basename(ref.path) === arg || path.resolve(ref.path) === path.resolve(arg));
  if (byPath.length === 1) return byPath[0]![0];
  const ids = Object.keys(project.media);
  const guess = a.suggest.closest(arg, [...ids, ...Object.values(project.media).map((r) => path.basename(r.path))]);
  throw a.error("MEDIA_NOT_FOUND", `No media "${arg}" in this project${byPath.length > 1 ? " (that file name is ambiguous, use the id)" : ""}.${guess === undefined ? "" : ` Did you mean \`${guess}\`?`}`, ids.length === 0 ? "Import a file first with `aive import <file>`." : `Media ids: ${ids.join(", ")}.`, { media: arg });
}

/** Parses a non-negative number option; `undefined` stays undefined. */
export function numberOption(a: AiveSdk, name: string, raw: string | boolean | undefined, usage: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number | undefined {
  if (raw === undefined) return undefined;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  const bad = !Number.isFinite(n) || (opts.integer === true && !Number.isInteger(n)) || (opts.min !== undefined && n < opts.min) || (opts.max !== undefined && n > opts.max);
  if (bad) {
    const range = opts.min !== undefined || opts.max !== undefined ? ` between ${opts.min ?? "-∞"} and ${opts.max ?? "∞"}` : "";
    throw usageError(a, `--${name} must be a${opts.integer === true ? " whole" : ""} number${range}, got "${String(raw)}".`, usage);
  }
  return n;
}

/** Media of the project that have probe information, as `[id, ref]` pairs (optionally only `only`). */
export function mediaEntries(project: Project, only?: string): [string, MediaRef][] {
  return Object.entries(project.media).filter(([id, ref]) => ref.info !== undefined && (only === undefined || id === only));
}

/** `m:ss.cc` (or `h:mm:ss.cc`): time rounded to a hundredth, the precision of transcript and verify labels. */
export function clock2(t: number): string {
  const cs = Math.round(Math.max(0, t) * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor(cs / 6000) % 60;
  const s = ((cs % 6000) / 100).toFixed(2).padStart(5, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Exact time text for commands: milliseconds with trailing zeros dropped, at least one decimal (`1:05.0`, `1:05.125`). */
export function exactTime(a: AiveSdk, t: number): string {
  const text = a.timeline.formatTime(t).replace(/(\.\d*?)0+$/, "$1");
  return text.endsWith(".") ? `${text}0` : text;
}

/** `t` rounded down to a millisecond (float noise tolerated): a range start written so it never lies after the true frame. */
export const floorMs = (t: number): number => Math.floor(t * 1000 + 1e-6) / 1000;

/** `t` rounded up to a millisecond (float noise tolerated): a range end written so it never lies before the true frame. */
export const ceilMs = (t: number): number => Math.ceil(t * 1000 - 1e-6) / 1000;

/** `a–b` in hundredths, e.g. `1:05.50–1:07.73`. */
export const range2 = (t0: number, t1: number): string => `${clock2(t0)}–${clock2(t1)}`;

/** Rounds to milliseconds (no float noise in JSON and comparisons). */
export const ms = (t: number): number => Math.round(t * 1000) / 1000;

/** One line of text: whitespace collapsed. */
export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** `1 word`, `2 words`. */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Rough token estimate of a text (characters / 4), as `timeline.md` reports. */
export const textTokens = (text: string): number => Math.ceil(text.length / 4);
