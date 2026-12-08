/** Resolves the file path of a project media reference. */
import { statSync } from "node:fs";
import path from "node:path";
import { AiveError } from "./errors.ts";
import { globalPaths } from "./paths.ts";
import type { MediaRef } from "./types.ts";

/** Prefix of paths that point into the global media library (`<aiveHome>/library`). */
const LIBRARY_PREFIX = "~library";

/**
 * Turns a path as stored in the project (relative, absolute, or `~library/...`) into an absolute path.
 * Stored paths use `/`. On Windows `\` separates too; on POSIX a backslash is an ordinary filename
 * character and is kept. A Windows-absolute path (`C:\...`, `\\server\...`) cannot be opened on
 * POSIX: MEDIA_NOT_FOUND with a hint, unless a local file of that relative name exists.
 */
function resolveStored(projectDir: string, stored: string): string {
  if (path.isAbsolute(stored)) return stored;
  // A Windows-absolute path cannot be opened on POSIX, unless it is really a local relative name.
  if (path.sep === "/" && path.win32.isAbsolute(stored) && !isFile(path.resolve(projectDir, stored))) {
    throw new AiveError(
      "MEDIA_NOT_FOUND",
      `Media path ${stored} is a Windows path; it cannot be opened on this system.`,
      "The project was made on Windows: re-import the file here (`aive import`), or use paths relative to the project folder.",
      { path: stored },
    );
  }
  const parts = stored.split(path.sep === "\\" ? /[\\/]/ : "/");
  if (parts[0] === LIBRARY_PREFIX) return path.join(globalPaths().library, ...parts.slice(1));
  return path.resolve(projectDir, ...parts);
}

/** True when `file` exists and is a regular file. */
function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Absolute path of the file to decode for a media reference.
 *  - `"source"`: `normalized` (the constant-frame-rate copy) when set, otherwise `path`.
 *  - `"proxy"`: `proxy` when set and present, otherwise the source file.
 * Relative paths resolve against `projectDir`; `~library/...` against the global library; forward
 * slashes work on every platform, backslashes only on Windows.
 * @throws AiveError MEDIA_NOT_FOUND when the chosen file does not exist.
 */
export function resolveMediaPath(projectDir: string, ref: MediaRef, use: "source" | "proxy"): string {
  if (use === "proxy" && ref.proxy !== undefined) {
    const proxy = resolveStored(projectDir, ref.proxy);
    if (isFile(proxy)) return proxy; // a missing proxy is regenerable: fall back to the source
  }
  const stored = ref.normalized ?? ref.path;
  const file = resolveStored(projectDir, stored);
  if (!isFile(file)) {
    throw new AiveError(
      "MEDIA_NOT_FOUND",
      `Media file not found: ${stored}`,
      "Run `aive import` to re-import the file (or move it back to this path).",
      { path: stored, resolved: file },
    );
  }
  return file;
}
