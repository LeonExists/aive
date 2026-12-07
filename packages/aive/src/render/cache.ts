/**
 * The render cache (`.aive/render-cache`): content-addressed files that a render reuses, which is
 * what makes long renders resumable (SPEC.md §3.3). A file appears under its final name only once it
 * is complete (written to a temp name, flushed, then hard-linked into place), so an interrupted render
 * never leaves a file that a later render would mistake for a finished one, and an entry, once
 * published, is never replaced: two renders of one project racing for the same key both end up using
 * the first one's file.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { link, open, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic, renameWithRetry } from "../core/fsutil.ts";
import { globalPaths } from "../core/paths.ts";
import { resolveBinaries } from "../engine/ffmpeg.ts";

/**
 * Part of every content key. Bump it whenever a change to the pipeline changes the pixels, samples or
 * bytes it produces for the same inputs, or the format of a cache file; old entries then stop matching.
 */
export const RENDER_VERSION = "aive-render-2";

/** Temp files older than this are leftovers of a render that was killed; newer ones may belong to a running render. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/** How long a hardware encoder that failed at runtime is skipped by `auto` (the encoder detection cache's lifetime). */
const ENCODER_FAILURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Marker inside temp file names (`.<name>.tmp-<pid>-<hex>`). */
const TEMP_MARK = ".tmp-";

/** `rm` options for cleanup: Windows may briefly hold a file that a killed process just closed. */
export const RM_OPTS = { force: true, maxRetries: 3 } as const;

/** sha256 over a JSON value, 32 hex characters: the content key of a cached file. */
export function contentKey(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

/** A temp name next to `file`: `.<name>.tmp-<pid>-<hex>` (dot-prefixed, so watchers can ignore it). */
export function tempPath(file: string): string {
  return path.join(path.dirname(file), `.${path.basename(file)}${TEMP_MARK}${process.pid}-${randomBytes(4).toString("hex")}`);
}

/** Flushes a file's data to disk. */
async function flush(file: string): Promise<void> {
  const fh = await open(file, "r+");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Error codes of `link()` on file systems without hard links (FAT/exFAT, some network shares). */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL"]);

/**
 * Publishes the finished temp file `tmp` as cache entry `file`, never replacing an entry that exists:
 * hard-link (fails with EEXIST when another render won the race, whose complete file is then used),
 * or, where hard links are unsupported, rename when nothing is there yet. `tmp` is removed.
 */
export async function publishFile(tmp: string, file: string): Promise<void> {
  await flush(tmp);
  try {
    await link(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code !== "EEXIST") {
      if (!NO_LINKS.has(code)) throw err;
      if ((await fileSize(file)) === undefined) await renameWithRetry(tmp, file);
    }
  } finally {
    await rm(tmp, RM_OPTS);
  }
}

/** Flushes `tmp` and renames it over `file` (the final output, which a new render replaces). */
export async function replaceFile(tmp: string, file: string): Promise<void> {
  await flush(tmp);
  await renameWithRetry(tmp, file);
}

/** Size of `file` in bytes, or undefined when it does not exist. */
export async function fileSize(file: string): Promise<number | undefined> {
  try {
    const s = await stat(file);
    return s.isFile() ? s.size : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes temp files in `dir` (of `name` only, when given) last written more than an hour ago:
 * leftovers of a killed render. Fresh ones may belong to a render that is still running.
 */
export async function removeStaleTemps(dir: string, name?: string, now = Date.now()): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const prefix = name === undefined ? "." : `.${name}${TEMP_MARK}`;
  await Promise.all(names.filter((n) => n.startsWith(prefix) && n.includes(TEMP_MARK)).map(async (n) => {
    const file = path.join(dir, n);
    try {
      if (now - (await stat(file)).mtimeMs > STALE_TEMP_MS) await rm(file, RM_OPTS);
    } catch {
      // gone already, or in use (Windows): leave it
    }
  }));
}

let identity: Promise<string> | undefined;

/**
 * First line of `ffmpeg -version`: part of every content key, so a different ffmpeg build (whose
 * decoder or encoder may produce other bits) never mixes its segments with an older build's.
 */
export function ffmpegIdentity(): Promise<string> {
  identity ??= new Promise<string>((resolve) => {
    const child = spawn(resolveBinaries().ffmpeg, ["-hide_banner", "-version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (out += d));
    child.once("error", () => resolve("unknown"));
    child.once("close", () => resolve(out.split(/\r?\n/)[0]?.trim() || "unknown"));
  });
  return identity;
}

/** `<aiveHome>/cache/encoder-failures.json`: encoder name → when it failed and with which ffmpeg. */
type FailureLog = Record<string, { at: number; ffmpeg: string }>;

const failureFile = (): string => path.join(globalPaths().cache, "encoder-failures.json");

async function readFailures(): Promise<FailureLog> {
  try {
    const parsed = JSON.parse(await readFile(failureFile(), "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as FailureLog) : {};
  } catch {
    return {};
  }
}

/** Names of encoders that failed at runtime with this ffmpeg build in the last 7 days (skipped by `auto`). */
export async function recentEncoderFailures(ffmpeg: string, now = Date.now()): Promise<Set<string>> {
  const log = await readFailures();
  return new Set(Object.entries(log).filter(([, f]) => f.ffmpeg === ffmpeg && now - f.at >= 0 && now - f.at < ENCODER_FAILURE_TTL_MS).map(([name]) => name));
}

/** Remembers that `name` failed at runtime, so `auto` does not try it first again for 7 days. Never throws. */
export async function recordEncoderFailure(name: string, ffmpeg: string): Promise<void> {
  try {
    const log = await readFailures();
    log[name] = { at: Date.now(), ffmpeg };
    await writeFileAtomic(failureFile(), `${JSON.stringify(log, null, 2)}\n`);
  } catch {
    // a read-only home must not break rendering
  }
}
