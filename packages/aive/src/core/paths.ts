/**
 * Canonical on-disk layout for aive. See SPEC.md §3.8.
 *
 * Always call `aiveHome()` instead of hard-coding `~/.aive`.
 * Use `node:path` exclusively — string concatenation is banned for paths.
 */
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { AiveError } from "./errors.ts";
import { PROJECT_FILE } from "./types.ts";

/**
 * Root of the aive home directory.
 * Uses `process.env.AIVE_HOME` when it is set to a non-empty string;
 * otherwise falls back to `~/.aive`.
 */
export function aiveHome(): string {
  const env = process.env["AIVE_HOME"];
  return env !== undefined && env.length > 0 ? env : path.join(os.homedir(), ".aive");
}

/** All paths that live under the global aive home directory. */
export function globalPaths(): {
  home: string;
  bin: string;
  models: string;
  plugins: string;
  library: string;
  styleMd: string;
  settings: string;
  manifest: string;
  cache: string;
} {
  const home = aiveHome();
  return {
    home,
    bin: path.join(home, "bin"),
    models: path.join(home, "models"),
    plugins: path.join(home, "plugins"),
    library: path.join(home, "library"),
    styleMd: path.join(home, "style.md"),
    settings: path.join(home, "settings.json"),
    manifest: path.join(home, "manifest.json"),
    cache: path.join(home, "cache"),
  };
}

/** All paths for a project rooted at `dir`. */
export function projectPaths(dir: string): {
  /** The project root directory. */
  dir: string;
  /** `project.aive.json` */
  file: string;
  /** Project-level `style.md` (overrides only). */
  styleMd: string;
  /** `aive/` folder containing md files. */
  mdDir: string;
  /** `aive/changelog.md` */
  changelog: string;
  /** `media/` — project-specific media. */
  media: string;
  /** `renders/` — final exports. */
  renders: string;
  /** `.aive/` — regenerable artefacts. */
  dot: string;
  /** `.aive/proxies` */
  proxies: string;
  /** `.aive/normalized` — VFR-to-CFR copies. */
  normalized: string;
  /** `.aive/versions` */
  versions: string;
  /** `.aive/frames` — rendered frame images. */
  frames: string;
  /** `.aive/render-cache` */
  renderCache: string;
  /** `.aive/cursor.json` — last timeline click. */
  cursor: string;
  /** `.aive/settings.json` — project-level settings overrides. */
  settings: string;
  /** `.aive/tmp` */
  tmp: string;
} {
  const dot = path.join(dir, ".aive");
  const mdDir = path.join(dir, "aive");
  return {
    dir,
    file: path.join(dir, PROJECT_FILE),
    styleMd: path.join(dir, "style.md"),
    mdDir,
    changelog: path.join(mdDir, "changelog.md"),
    media: path.join(dir, "media"),
    renders: path.join(dir, "renders"),
    dot,
    proxies: path.join(dot, "proxies"),
    normalized: path.join(dot, "normalized"),
    versions: path.join(dot, "versions"),
    frames: path.join(dot, "frames"),
    renderCache: path.join(dot, "render-cache"),
    cursor: path.join(dot, "cursor.json"),
    settings: path.join(dot, "settings.json"),
    tmp: path.join(dot, "tmp"),
  };
}

/**
 * Walk the directory tree upward from `start`, returning the first directory
 * that contains `project.aive.json`.
 *
 * @throws `AiveError("PROJECT_NOT_FOUND")` if no project is found.
 */
export function findProjectDir(start: string): string {
  let current = path.resolve(start);
  while (true) {
    try {
      if (fs.statSync(path.join(current, PROJECT_FILE)).isFile()) return current;
    } catch { /* not found or not a file — keep walking */ }
    const parent = path.dirname(current);
    if (parent === current) break; // reached the filesystem root
    current = parent;
  }
  throw new AiveError(
    "PROJECT_NOT_FOUND",
    `No project found at or above "${start}".`,
    "Run inside a project folder or create one with `aive new <name>`."
  );
}
