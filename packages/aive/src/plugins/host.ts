/**
 * Plugin host (SPEC.md §4): loads the modules of enabled, compatible plugins and exposes what
 * they register. Discovery and manifest checks live in `manifest.ts`, enable/disable/add in
 * `manage.ts` (both re-exported here, so callers can import everything from this file).
 *
 * One bad plugin never breaks the others: every failure becomes a plugin status with
 * state `error` / `incompatible` and a reason written for Claude and the user.
 * Disabled plugins keep their files but their modules are never imported.
 *
 * Phase 1 limits: plugin modules go through Node's import cache, so there is no in-process hot
 * reload (restart aive after editing a plugin); and only the `cli` and `validate` hooks have a
 * module-side shape that is enforced, the other manifest hooks are declared but not yet checked.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import semver from "semver";
import { AiveError } from "../core/errors.ts";
import { globalPaths } from "../core/paths.ts";
import type { AivePlugin, CliCommand, HookName, PluginContext, PluginManifest } from "../core/plugin-api.ts";
import { checkSettingDefs, loadSettings, type SettingDef } from "../core/settings.ts";
import type { Project } from "../core/types.ts";
import { validateProject, type PluginValidator } from "../core/validate.ts";
import { CORE_VERSION } from "../core/version.ts";
import { BUILTIN_PLUGINS_DIR, NAME_RE, baseStatus, discoverPlugins, errMsg, isRecord, isStringArray, statKind, type DiscoveredPlugin } from "./manifest.ts";

import { enabledFromSettings } from "./manage.ts";

export { BUILTIN_PLUGINS_DIR, discoverPlugins, type DiscoveredPlugin } from "./manifest.ts";
export { addPlugin, disablePlugin, enablePlugin } from "./manage.ts";

/** Lifecycle state of a plugin as seen by the host. */
export type PluginState = "enabled" | "disabled" | "incompatible" | "error";

/** What `aive plugins list` shows about one plugin. `reason` explains `incompatible` and `error`. */
export interface PluginStatus {
  name: string;
  version: string;
  description: string;
  /** Absolute plugin folder. */
  dir: string;
  source: "builtin" | "user";
  state: PluginState;
  reason?: string;
  /** Hooks the manifest declares (empty when the manifest is unusable). */
  hooks: HookName[];
}

/** Everything the enabled plugins register, plus the status of every plugin found. */
export interface PluginHost {
  /** All plugins found: built-in first, then user plugins, each sorted by folder name. */
  plugins: PluginStatus[];
  /** Status by name (the built-in one when a user plugin clashes with its name). */
  get(name: string): PluginStatus | undefined;
  /** One entry per enabled plugin: its parsed schema and `validate` hook, for `validateProject`. */
  validators(): PluginValidator[];
  /** CLI subcommands of enabled plugins. */
  commands(): CliCommand[];
  /** Settings of enabled plugins, keys prefixed `plugins.<name>.`. */
  settingDefs(): SettingDef[];
  /** Absolute skill folders of enabled plugins (disabled and broken plugins' skills are hidden from Claude). */
  skills(): { plugin: string; dir: string }[];
  /** A {@link PluginContext} for running hooks and commands: resolves core and plugin settings. */
  context(): PluginContext;
}

/**
 * Names of core CLI commands; plugins may not register commands with these names. Commands that
 * belong to plugins (e.g. `vision`, `library`) are deliberately not listed.
 */
export const RESERVED_COMMANDS: readonly string[] = [
  "new", "import", "validate", "save", "history", "undo", "render", "frames", "preview", "cursor", "settings",
  "plugins", "doctor", "help", "style", "archive", "restore", "uninstall",
];

/** How long a plugin module may take to import before it is marked as hanging. */
const DEFAULT_IMPORT_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------- loading one plugin

/** What one enabled plugin contributes. */
interface Loaded {
  validator: PluginValidator;
  commands: CliCommand[];
  defs: SettingDef[];
  skills: string[];
}

/** Parses a plugin's settings file into setting defs keyed `plugins.<name>.<key>`; core rules are checked by `checkSettingDefs`. */
function parseSettingsFile(text: string, file: string, plugin: string): SettingDef[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`settings file ${file} is not valid JSON: ${errMsg(err)}`);
  }
  if (!Array.isArray(raw)) throw new Error(`settings file ${file} must be a JSON array of { key, type, default, explain }`);
  const defs = raw.map((entry: unknown, i): SettingDef => {
    const where = `settings file ${file}, entry ${i}`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    if (typeof entry["key"] !== "string") throw new Error(`${where}: "key" must be a string`);
    if (typeof entry["explain"] !== "string" || entry["explain"] === "") throw new Error(`${where} ("${entry["key"]}"): "explain" must be a non-empty string`);
    const def: SettingDef = { key: `plugins.${plugin}.${entry["key"]}`, type: entry["type"] as SettingDef["type"], default: entry["default"], explain: entry["explain"] };
    if (entry["enum"] !== undefined) {
      if (!isStringArray(entry["enum"])) throw new Error(`${where} ("${entry["key"]}"): "enum" must be an array of strings`);
      def.enum = entry["enum"];
    }
    for (const bound of ["min", "max"] as const) {
      const v = entry[bound];
      if (v === undefined) continue;
      if (typeof v !== "number") throw new Error(`${where} ("${entry["key"]}"): "${bound}" must be a number`);
      def[bound] = v;
    }
    if (entry["integer"] === true) def.integer = true;
    return def;
  });
  checkSettingDefs(defs);
  return defs;
}

/** Checks the `cli` export shape; returns the commands. Throws a readable Error. */
function parseCommands(cli: unknown): CliCommand[] {
  if (!Array.isArray(cli)) throw new Error(`the "cli" export must be an array of { name, summary, usage, run }`);
  const names: string[] = [];
  cli.forEach((c: unknown, i) => {
    if (!isRecord(c)) throw new Error(`cli[${i}] must be an object { name, summary, usage, run }`);
    for (const field of ["name", "summary", "usage"] as const) {
      if (typeof c[field] !== "string" || c[field] === "") throw new Error(`cli[${i}] needs a non-empty string "${field}"`);
    }
    if (typeof c["run"] !== "function") throw new Error(`cli[${i}] ("${String(c["name"])}") needs a "run" function`);
    if (!NAME_RE.test(c["name"] as string)) throw new Error(`cli[${i}] name "${String(c["name"])}" is invalid: use lower-case letters, digits and "-"`);
    if (names.includes(c["name"] as string)) throw new Error(`cli registers the command "${String(c["name"])}" twice`);
    names.push(c["name"] as string);
  });
  return cli as CliCommand[];
}

/**
 * Imports a module, failing with a readable error if it has not finished after `timeoutMs`
 * (e.g. a top-level `await` that never settles). The import itself cannot be cancelled: a
 * hanging module keeps running in the background, we just stop waiting for it.
 */
async function importWithTimeout(file: string, label: string, timeoutMs: number): Promise<{ default?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish loading in ${timeoutMs / 1000} s (a top-level await that never ends?)`)), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([import(pathToFileURL(file).href) as Promise<{ default?: unknown }>, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

interface LoadEnv {
  ctx: () => PluginContext;
  owners: Map<string, string>;
  reserved: readonly string[];
  timeoutMs: number;
}

/** Loads one enabled, compatible plugin; throws an Error whose message is the status reason. */
async function loadEnabled(d: DiscoveredPlugin & { manifest: PluginManifest }, env: LoadEnv): Promise<Loaded> {
  const { manifest, dir, name } = d;
  const read = (rel: string): string => fs.readFileSync(path.resolve(dir, rel), "utf8");

  let schema: object | undefined;
  if (manifest.schema !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(read(manifest.schema));
    } catch (err) {
      throw new Error(`schema file ${manifest.schema} is not valid JSON: ${errMsg(err)}`);
    }
    if (!isRecord(parsed)) throw new Error(`schema file ${manifest.schema} must contain a JSON Schema object`);
    schema = parsed;
  }
  const defs = manifest.settings === undefined ? [] : parseSettingsFile(read(manifest.settings), manifest.settings, name);

  let plugin: AivePlugin = {};
  const mainRel = manifest.main ?? "index.ts";
  const mainAbs = path.resolve(dir, mainRel);
  if (statKind(mainAbs) === "file") {
    let mod: { default?: unknown };
    try {
      mod = await importWithTimeout(mainAbs, mainRel, env.timeoutMs);
    } catch (err) {
      const msg = errMsg(err);
      throw new Error(msg.startsWith(`${mainRel} did not finish`) ? msg : `could not load ${mainRel}: ${msg}`);
    }
    if (!isRecord(mod.default)) throw new Error(`${mainRel} must have a default export that is an object (the plugin), e.g. \`export default { cli: [...] }\``);
    plugin = mod.default as AivePlugin;
  }

  const hooks = manifest.hooks ?? [];
  for (const hook of ["cli", "validate"] as const) {
    const declared = hooks.includes(hook);
    const exported = (plugin as Record<string, unknown>)[hook] !== undefined;
    if (declared && !exported) throw new Error(`aive-plugin.json "hooks" lists "${hook}" but ${mainRel} does not export \`${hook}\`; add it or remove the hook`);
    if (!declared && exported) throw new Error(`${mainRel} exports \`${hook}\` but aive-plugin.json "hooks" does not list "${hook}"; add it to "hooks"`);
  }
  if (plugin.validate !== undefined && typeof plugin.validate !== "function") throw new Error(`the "validate" export must be a function (project, ctx) => Issue[]`);
  const commands = plugin.cli === undefined ? [] : parseCommands(plugin.cli);
  for (const c of commands) {
    if (env.reserved.includes(c.name)) throw new Error(`command "${c.name}" is reserved for the aive core; rename it`);
    const owner = env.owners.get(c.name);
    if (owner !== undefined) throw new Error(`command "${c.name}" is already registered by plugin "${owner}"; rename it`);
  }
  for (const c of commands) env.owners.set(c.name, name);

  const validate = plugin.validate;
  const validator: PluginValidator = { name };
  if (schema !== undefined) validator.schema = schema;
  if (validate !== undefined) validator.validate = (project: Project) => validate.call(plugin, project, env.ctx());
  const skills = (manifest.skills ?? []).map((rel) => path.resolve(dir, rel));
  return { validator, commands, defs, skills };
}

// ---------------------------------------------------------------- host

/**
 * Discovers all plugins and loads the enabled, compatible ones. Never throws for a single bad
 * plugin: it is reported with state `error`. Names in `enabled` that match no plugin are ignored.
 * `reservedCommands` (default {@link RESERVED_COMMANDS}) lets the CLI own the list of core commands;
 * `importTimeoutMs` (default 10 s) bounds how long a plugin module may take to import.
 */
export async function loadPlugins(
  opts: {
    builtinDir?: string;
    userDir?: string;
    enabled?: readonly string[];
    coreVersion?: string;
    projectDir?: string;
    reservedCommands?: readonly string[];
    importTimeoutMs?: number;
  } = {},
): Promise<PluginHost> {
  const builtinDir = opts.builtinDir ?? BUILTIN_PLUGINS_DIR;
  const userDir = opts.userDir ?? globalPaths().plugins;
  const coreVersion = opts.coreVersion ?? CORE_VERSION;
  const enabled = new Set(opts.enabled ?? enabledFromSettings(opts.projectDir));
  const { projectDir } = opts;

  const allDefs: SettingDef[] = [];
  const loaded: Loaded[] = [];
  const statuses: PluginStatus[] = [];
  const context = (): PluginContext => ({
    ...(projectDir === undefined ? {} : { projectDir }),
    validate: (doc) => validateProject(doc, { plugins: loaded.map((l) => l.validator), disabledPlugins: statuses.filter((s) => s.state === "disabled").map((s) => s.name) }),
    setting: (key: string) => {
      try {
        return loadSettings({ projectDir, extraDefs: allDefs }).get(key);
      } catch (err) {
        // A bad plugin value in a settings file: name the key and how to remove it.
        const bad = err instanceof AiveError && err.code === "SETTINGS_FILE_INVALID" ? allDefs.find((d) => err.message.includes(`"${d.key}"`)) : undefined;
        if (bad === undefined || !(err instanceof AiveError)) throw err;
        throw new AiveError("SETTINGS_FILE_INVALID", err.message, `Fix the value of "${bad.key}" or reset it with \`aive settings unset ${bad.key}\`.`, { key: bad.key });
      }
    },
  });

  const env: LoadEnv = { ctx: context, owners: new Map(), reserved: opts.reservedCommands ?? RESERVED_COMMANDS, timeoutMs: opts.importTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS };
  for (const d of await discoverPlugins({ builtinDir, userDir })) {
    const status = baseStatus(d, coreVersion);
    statuses.push(status);
    if (d.manifest === undefined || status.state !== "disabled" || !enabled.has(d.name)) continue;
    try {
      const l = await loadEnabled({ ...d, manifest: d.manifest }, env);
      loaded.push(l);
      allDefs.push(...l.defs);
      status.state = "enabled";
    } catch (err) {
      status.state = "error";
      status.hooks = [];
      status.reason = errMsg(err);
    }
  }

  return {
    plugins: statuses,
    get: (name) => statuses.find((s) => s.name === name),
    validators: () => loaded.map((l) => l.validator),
    commands: () => loaded.flatMap((l) => l.commands),
    settingDefs: () => [...allDefs],
    skills: () => loaded.flatMap((l) => l.skills.map((dir) => ({ plugin: l.validator.name, dir }))),
    context,
  };
}
