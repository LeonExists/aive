/**
 * Plugin manifests (SPEC.md §4): reading and checking `aive-plugin.json` and discovering plugin
 * folders on disk. Nothing here loads plugin code.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { HOOK_NAMES, type HookName, type PluginManifest } from "../core/plugin-api.ts";
import { didYouMean } from "../core/suggest.ts";
import type { PluginStatus } from "./host.ts";

/** A plugin folder as found on disk: manifest read and checked, no code loaded. */
export interface DiscoveredPlugin {
  /** Folder name (equals `manifest.name` when the manifest is valid). */
  name: string;
  /** Absolute plugin folder. */
  dir: string;
  source: "builtin" | "user";
  /** Set when the manifest is valid. */
  manifest?: PluginManifest;
  /** Why the plugin cannot be used (bad manifest, name clash). */
  error?: string;
}

/** Folder with the built-in plugins: `packages/aive/plugins`. */
export const BUILTIN_PLUGINS_DIR: string = fileURLToPath(new URL("../../plugins", import.meta.url));

/** File name of a plugin's manifest. */
export const MANIFEST_FILE = "aive-plugin.json";
/** Allowed plugin and CLI command names. */
export const NAME_RE = /^[a-z][a-z0-9-]*$/;
const MANIFEST_FIELDS = ["$schema", "name", "version", "core", "description", "main", "schema", "settings", "skills", "components", "presets", "hooks"];

// ---------------------------------------------------------------- small helpers

/** True for plain JSON objects (not arrays, not null). */
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Message of any thrown value. */
export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** True for arrays of strings. */
export const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** `needs core ^2.0.0, this aive has core 1.0.0` */
export const incompatibleReason = (core: string, coreVersion: string): string => `needs core ${core}, this aive has core ${coreVersion}`;

/**
 * Absolute path of `rel` inside `dir`, or undefined when it is empty, absolute or escapes `dir`
 * (a name like `..foo` is a legal child, `..` and `../x` are not).
 */
export function insideDir(dir: string, rel: string): string | undefined {
  if (rel === "" || path.isAbsolute(rel)) return undefined;
  const abs = path.resolve(dir, rel);
  const back = path.relative(dir, abs);
  return back === "" || back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back) ? undefined : abs;
}

/** Whether `p` is a file, a directory, or neither/missing. */
export function statKind(p: string): "file" | "dir" | undefined {
  try {
    const s = fs.statSync(p);
    return s.isDirectory() ? "dir" : s.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- manifest validation

/**
 * Checks a parsed manifest against the folder it came from. Returns the manifest when there are
 * no problems, otherwise the list of problems (each one says what is wrong and how to fix it).
 * `folderName` is the folder the plugin must be named after (omit it when checking a source to add).
 */
export function validateManifest(raw: unknown, dir: string, folderName?: string): { manifest?: PluginManifest; problems: string[] } {
  if (!isRecord(raw)) return { problems: [`${MANIFEST_FILE} must be a JSON object`] };
  const problems: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!MANIFEST_FIELDS.includes(key)) problems.push(`unknown field "${key}" in ${MANIFEST_FILE}.${didYouMean(key, MANIFEST_FIELDS)}`);
  }

  const name = raw["name"];
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    problems.push(`name ${JSON.stringify(name)} is invalid: use lower-case letters, digits and "-", starting with a letter (e.g. "my-plugin")`);
  } else if (name === "enabled") {
    problems.push(`name "enabled" is reserved (it would clash with the plugins.enabled setting); pick another name`);
  } else if (folderName !== undefined && name !== folderName) {
    problems.push(`name "${name}" must equal the plugin's folder name "${folderName}"; rename the folder or the name`);
  }

  const version = raw["version"];
  if (typeof version !== "string" || semver.valid(version) === null) {
    problems.push(`version ${JSON.stringify(version)} is not a valid semver version (e.g. "1.0.0")`);
  }
  const core = raw["core"];
  if (typeof core !== "string" || semver.validRange(core) === null) {
    problems.push(`core ${JSON.stringify(core)} is not a valid semver range (e.g. "^1.0.0")`);
  }
  if (typeof raw["description"] !== "string") problems.push(`description must be a string`);

  let hooks: HookName[] = [];
  const rawHooks = raw["hooks"];
  if (rawHooks !== undefined) {
    if (!isStringArray(rawHooks)) problems.push(`hooks must be an array of hook names (${HOOK_NAMES.join(", ")})`);
    else {
      for (const h of rawHooks) {
        if (!(HOOK_NAMES as readonly string[]).includes(h)) problems.push(`unknown hook "${h}".${didYouMean(h, HOOK_NAMES)} Known hooks: ${HOOK_NAMES.join(", ")}`);
      }
      hooks = rawHooks.filter((h): h is HookName => (HOOK_NAMES as readonly string[]).includes(h));
    }
  }

  const checkFile = (field: "main" | "schema" | "settings", required: boolean): void => {
    const rel = raw[field];
    if (rel === undefined && !required) return;
    const wanted = rel === undefined ? "index.ts" : rel;
    if (typeof wanted !== "string") {
      problems.push(`${field} must be a file path (string)`);
      return;
    }
    const abs = insideDir(dir, wanted);
    if (abs === undefined) problems.push(`${field} "${wanted}" must be a relative path inside the plugin folder`);
    else if (statKind(abs) !== "file") problems.push(`${field} file "${wanted}" does not exist in the plugin folder; create it or remove "${field}" from ${MANIFEST_FILE}`);
  };
  checkFile("main", raw["main"] !== undefined || hooks.length > 0);
  checkFile("schema", false);
  checkFile("settings", false);

  for (const field of ["skills", "components", "presets"] as const) {
    const list = raw[field];
    if (list === undefined) continue;
    if (!isStringArray(list)) {
      problems.push(`${field} must be an array of folder paths`);
      continue;
    }
    for (const rel of list) {
      const abs = insideDir(dir, rel);
      if (abs === undefined) problems.push(`${field} entry "${rel}" must be a relative path inside the plugin folder`);
      else if (field === "skills" && statKind(abs) !== "dir") problems.push(`skills folder "${rel}" does not exist in the plugin folder; create it or remove it from "skills"`);
    }
  }

  return problems.length === 0 ? { manifest: raw as unknown as PluginManifest, problems } : { problems };
}

/** Reads and parses `aive-plugin.json` in `dir`; returns the read/parse problem instead of throwing. */
export async function readManifestFile(dir: string): Promise<{ raw?: unknown; error?: string }> {
  let text: string;
  try {
    text = await fs.promises.readFile(path.join(dir, MANIFEST_FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { error: `no ${MANIFEST_FILE} in this folder; a plugin folder needs one (see SPEC.md §4)` };
    return { error: `cannot read ${MANIFEST_FILE}: ${errMsg(err)}` };
  }
  try {
    return { raw: JSON.parse(text) };
  } catch (err) {
    return { error: `${MANIFEST_FILE} is not valid JSON: ${errMsg(err)}` };
  }
}

// ---------------------------------------------------------------- discovery

/** Subfolders of `dir` that may hold a plugin; a missing dir yields none. */
async function listPluginFolders(dir: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw err;
  }
  return entries
    .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && (e.isDirectory() || (e.isSymbolicLink() && statKind(path.join(dir, e.name)) === "dir")))
    .map((e) => e.name)
    .sort();
}

/**
 * Finds plugin folders in the built-in and user dirs and checks their manifests. Loads no plugin
 * code. Built-in plugins come first; a user plugin named like a built-in is reported as an error.
 */
export async function discoverPlugins(dirs: { builtinDir: string; userDir: string }): Promise<DiscoveredPlugin[]> {
  const out: DiscoveredPlugin[] = [];
  const builtinNames = new Set<string>();
  for (const source of ["builtin", "user"] as const) {
    const root = source === "builtin" ? dirs.builtinDir : dirs.userDir;
    for (const name of await listPluginFolders(root)) {
      const dir = path.resolve(root, name);
      const found: DiscoveredPlugin = { name, dir, source };
      const { raw, error } = await readManifestFile(dir);
      if (error !== undefined) found.error = error;
      else {
        const checked = validateManifest(raw, dir, name);
        if (checked.manifest !== undefined) found.manifest = checked.manifest;
        else found.error = checked.problems.join("; ");
      }
      if (source === "builtin") builtinNames.add(name);
      else if (builtinNames.has(name)) {
        delete found.manifest;
        found.error = `a built-in plugin with this name exists; rename the folder and the "name" in ${MANIFEST_FILE}`;
      }
      out.push(found);
    }
  }
  return out;
}

/**
 * The status of a discovered plugin before any code is loaded: `error` for an unusable manifest,
 * `incompatible` for a core mismatch, otherwise `disabled`.
 */
export function baseStatus(d: DiscoveredPlugin, coreVersion: string): PluginStatus {
  const m = d.manifest;
  const status: PluginStatus = {
    name: d.name,
    version: typeof m?.version === "string" ? m.version : "",
    description: typeof m?.description === "string" ? m.description : "",
    dir: d.dir,
    source: d.source,
    state: "error",
    hooks: [],
  };
  if (m === undefined) {
    status.reason = d.error ?? "invalid plugin";
    return status;
  }
  status.hooks = m.hooks ?? [];
  if (!semver.satisfies(coreVersion, m.core)) {
    status.state = "incompatible";
    status.reason = incompatibleReason(m.core, coreVersion);
  } else status.state = "disabled";
  return status;
}
