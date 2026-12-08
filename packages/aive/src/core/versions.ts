/**
 * Versions of `project.aive.json` (SPEC.md §2, §5.3): every edit is a snapshot in
 * `<dir>/.aive/versions/` (`v0001.json` ... plus `index.json`) and a changelog entry.
 * History is linear: undo restores old content as a NEW version, nothing is deleted.
 *
 * Saves are serialised within one process. Saves from different processes are NOT locked:
 * the CLI is expected to be the only writer at a time.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { appendChangelog } from "./changelog.ts";
import { AiveError } from "./errors.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { projectPaths } from "./paths.ts";

/** One saved version of the project file. */
export interface Version {
  n: number;
  /** ISO time of saving. */
  time: string;
  /** sha256 (hex) of the file bytes. */
  hash: string;
  message: string;
  why?: string;
  source: "cli" | "auto" | "undo" | "new";
  /** Set by `undo` only: the earlier version whose content was written back. Such versions are not edits. */
  restored?: number;
}

/** Options for tests: inject the clock. */
export interface VersionOpts {
  now?: () => Date;
}

const SOURCES: readonly string[] = ["cli", "auto", "undo", "new"];
const SNAPSHOT_NAME = /^v(\d{4,})\.json$/;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const snapshotPath = (dir: string, n: number): string => join(projectPaths(dir).versions, `v${String(n).padStart(4, "0")}.json`);
const indexPath = (dir: string): string => join(projectPaths(dir).versions, "index.json");

/** Runs `fn` after all earlier serialised calls finished (module-level queue). */
let queue: Promise<unknown> = Promise.resolve();
function serialise<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** Reads the project file bytes; throws PROJECT_NOT_FOUND when missing. */
async function readProjectBytes(dir: string): Promise<Buffer> {
  try {
    return await readFile(projectPaths(dir).file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new AiveError("PROJECT_NOT_FOUND", `No project file in ${dir}.`, "Run `aive new <name>` or cd into a project folder.", { dir });
  }
}

const corrupt = (dir: string, why: string): AiveError =>
  new AiveError("VERSIONS_CORRUPT", `Version index is invalid (${why}): ${indexPath(dir)}`, "Delete .aive/versions/index.json; it is rebuilt from the v*.json snapshots.", { file: indexPath(dir) });

/** Checks that parsed JSON is an array of well-formed versions. */
function parseIndex(dir: string, text: string): Version[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw corrupt(dir, "not valid JSON");
  }
  if (!Array.isArray(data)) throw corrupt(dir, "not an array");
  for (const v of data as unknown[]) {
    const o = v as Record<string, unknown> | null;
    const ok =
      typeof o === "object" && o !== null &&
      Number.isInteger(o["n"]) && (o["n"] as number) >= 1 &&
      typeof o["time"] === "string" && typeof o["hash"] === "string" && typeof o["message"] === "string" &&
      typeof o["source"] === "string" && SOURCES.includes(o["source"]) &&
      (o["why"] === undefined || typeof o["why"] === "string") &&
      (o["restored"] === undefined || Number.isInteger(o["restored"]));
    if (!ok) throw corrupt(dir, "bad entry");
  }
  return data as Version[];
}

/** Numbers of the snapshot files present in the versions folder, ascending. */
async function scanSnapshots(dir: string): Promise<number[]> {
  let names: string[];
  try {
    names = await readdir(projectPaths(dir).versions);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return names.flatMap((name) => SNAPSHOT_NAME.exec(name)?.[1]).filter((s): s is string => s !== undefined).map(Number).sort((a, b) => a - b);
}

/** Rebuilds index entries from snapshot files (used when index.json is missing). */
async function rebuildIndex(dir: string, numbers: number[]): Promise<Version[]> {
  const out: Version[] = [];
  for (const n of numbers) {
    const file = snapshotPath(dir, n);
    const [bytes, info] = await Promise.all([readFile(file), stat(file)]);
    out.push({ n, time: info.mtime.toISOString(), hash: sha256(bytes), message: "Recovered from snapshot (index was missing)", source: "auto" });
  }
  return out;
}

/** All versions, oldest first. Empty when none were saved yet. A missing index is rebuilt from the snapshots. */
export async function listVersions(dir: string): Promise<Version[]> {
  let text: string;
  try {
    text = await readFile(indexPath(dir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return rebuildIndex(dir, await scanSnapshots(dir));
  }
  return parseIndex(dir, text);
}

/** The latest version, or null when none. */
export async function currentVersion(dir: string): Promise<Version | null> {
  const all = await listVersions(dir);
  return all[all.length - 1] ?? null;
}

const notFound = (n: number, all: Version[]): AiveError =>
  new AiveError("VERSION_NOT_FOUND", `Version ${n} does not exist.`, "`aive history` lists versions.", { n, latest: all[all.length - 1]?.n ?? 0 });

/** File text of version `n`; throws VERSION_NOT_FOUND for unknown n. */
export async function readVersion(dir: string, n: number): Promise<string> {
  const all = await listVersions(dir);
  if (!all.some((v) => v.n === n)) throw notFound(n, all);
  return readFile(snapshotPath(dir, n), "utf8");
}

/** True when the project file differs from the latest version (or nothing was saved yet). */
export async function isDirty(dir: string): Promise<boolean> {
  const latest = await currentVersion(dir);
  if (!latest) return true;
  return sha256(await readProjectBytes(dir)) !== latest.hash;
}

/** Writes snapshot, index and changelog entry for `bytes` as the next version (no dedup). Never overwrites a snapshot. */
async function record(dir: string, bytes: Uint8Array, entry: { message: string; why?: string; source: Version["source"]; restored?: number }, opts?: VersionOpts): Promise<Version> {
  const all = await listVersions(dir);
  const onDisk = await scanSnapshots(dir);
  const n = Math.max(all[all.length - 1]?.n ?? 0, onDisk[onDisk.length - 1] ?? 0) + 1;
  const version: Version = { n, time: (opts?.now?.() ?? new Date()).toISOString(), hash: sha256(bytes), message: entry.message, source: entry.source };
  if (entry.why !== undefined) version.why = entry.why;
  if (entry.restored !== undefined) version.restored = entry.restored;
  // "wx": fail instead of overwriting an existing snapshot. A crash here leaves an orphan file that the
  // index does not list; the next save simply numbers after it.
  await mkdir(projectPaths(dir).versions, { recursive: true });
  const fh = await open(snapshotPath(dir, n), "wx");
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await writeFileAtomic(indexPath(dir), `${JSON.stringify([...all, version], null, 2)}\n`);
  const log = { version: version.n, time: version.time, what: entry.message };
  await appendChangelog(dir, entry.why !== undefined ? { ...log, why: entry.why } : log);
  return version;
}

async function saveUnlocked(dir: string, entry: { message: string; why?: string; source: Version["source"] }, opts?: VersionOpts): Promise<Version | null> {
  const bytes = await readProjectBytes(dir);
  const latest = await currentVersion(dir);
  if (latest && latest.hash === sha256(bytes)) return null;
  return record(dir, bytes, entry, opts);
}

/** Saves the current project file as a new version and logs it. Returns null when it equals the latest version. */
export function saveVersion(dir: string, entry: { message: string; why?: string; source: Version["source"] }, opts?: VersionOpts): Promise<Version | null> {
  return serialise(() => saveUnlocked(dir, entry, opts));
}

/** Saves unsaved manual edits (source "auto") so a restore never loses them. Returns the version, or null if clean. */
async function preserveUnsaved(dir: string, opts?: VersionOpts): Promise<Version | null> {
  if (!(await isDirty(dir))) return null;
  return saveUnlocked(dir, { message: "Unsaved manual edit (saved before undo)", source: "auto" }, opts);
}

/** Writes snapshot `n` into the project file and records it as a new "undo" version (`restored` only for real undos). */
async function restoreInto(dir: string, n: number, label: string, markRestored: boolean, opts?: VersionOpts): Promise<Version> {
  const bytes = await readFile(snapshotPath(dir, n));
  await writeFileAtomic(projectPaths(dir).file, bytes);
  const entry = { message: `${label}: back to v${n}`, source: "undo" as const };
  return record(dir, bytes, markRestored ? { ...entry, restored: n } : entry, opts);
}

/**
 * The version whose content a version stands for: the target of an undo (`restored`), else itself.
 * `restored` always names a version that has no `restored` itself, so this needs no recursion.
 */
const effective = (v: Version): number => v.restored ?? v.n;

/** The state before version `n`: the effective content of the version stored right before it, or null. */
function previousState(all: Version[], n: number): number | null {
  const i = all.findIndex((v) => v.n === n);
  return i > 0 ? effective(all[i - 1]!) : null;
}

/**
 * Goes back `steps` edits (default 1) like an editor's undo, recorded as a NEW version (source "undo").
 * Starting point is the latest version's effective position (`restored ?? n`); each step moves to the
 * content of the version stored right before that position, so undo versions are never counted as edits:
 * v1 v2 v3, undo -> v4 (=v2), undo -> v5 (=v1), undo -> NOTHING_TO_UNDO. An edit after an undo is a new
 * position, and undoing it returns to the content before that edit. Unsaved manual edits are saved first.
 * Throws NOTHING_TO_UNDO when history is too short (the message names a manual edit saved on the way).
 */
export function undo(dir: string, steps = 1, opts?: VersionOpts): Promise<Version> {
  return serialise(async () => {
    if (!Number.isInteger(steps) || steps < 1) {
      throw new AiveError("STEPS_INVALID", `Cannot undo ${steps} steps.`, "Pass a whole number of 1 or more.", { steps });
    }
    const saved = await preserveUnsaved(dir, opts);
    const all = await listVersions(dir);
    let target: number | null = all.length > 0 ? effective(all[all.length - 1]!) : null;
    for (let i = 0; i < steps && target !== null; i++) target = previousState(all, target);
    if (target === null) {
      const note = saved ? ` Your unsaved manual edit was saved as v${saved.n}.` : "";
      throw new AiveError("NOTHING_TO_UNDO", `Cannot undo ${steps} step(s): history is too short.${note}`, "`aive history` lists versions.", { steps, versions: all.length, ...(saved ? { savedAs: saved.n } : {}) });
    }
    return restoreInto(dir, target, "Undo", true, opts);
  });
}

/**
 * Restores version `n` as a new version (source "undo", no `restored`: it counts as an edit, so `undo` afterwards
 * returns to the state before the restore). Unsaved manual edits are saved first. Throws VERSION_NOT_FOUND for unknown n.
 */
export function restoreVersion(dir: string, n: number, opts?: VersionOpts): Promise<Version> {
  return serialise(async () => {
    const all = await listVersions(dir);
    if (!all.some((v) => v.n === n)) throw notFound(n, all);
    await preserveUnsaved(dir, opts);
    return restoreInto(dir, n, "Restore", false, opts);
  });
}
