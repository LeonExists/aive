/**
 * Managing plugins on disk and in settings (SPEC.md §4): enable, disable and add (local folder).
 * Loading and running plugins is in `host.ts`.
 */
import fs from "node:fs";
import path from "node:path";
import semver from "semver";
import { AiveError } from "../core/errors.ts";
import { renameWithRetry } from "../core/fsutil.ts";
import { globalPaths } from "../core/paths.ts";
import { loadSettings, setSetting } from "../core/settings.ts";
import { didYouMean } from "../core/suggest.ts";
import { CORE_VERSION } from "../core/version.ts";
import type { PluginStatus } from "./host.ts";
import { BUILTIN_PLUGINS_DIR, MANIFEST_FILE, baseStatus, discoverPlugins, errMsg, incompatibleReason, readManifestFile, statKind, validateManifest } from "./manifest.ts";

/** Reads `plugins.enabled` from the settings (project overrides global). */
export function enabledFromSettings(projectDir?: string): string[] {
  return loadSettings({ projectDir }).get("plugins.enabled") as string[];
}

/** Where to write and which plugin folders to look at when enabling or disabling. */
export interface ToggleOpts {
  scope: "global" | "project";
  projectDir?: string;
  builtinDir?: string;
  userDir?: string;
  coreVersion?: string;
}

/**
 * Shared by enable/disable: validates the name, then rewrites `plugins.enabled` in the given scope.
 * The new list is derived from the list in effect at that moment: for project scope that is
 * project-over-global, so the project file receives a snapshot of it (later global changes no
 * longer show through); for global scope it is the global list.
 */
async function toggle(name: string, enable: boolean, opts: ToggleOpts): Promise<void> {
  const found = await discoverPlugins({ builtinDir: opts.builtinDir ?? BUILTIN_PLUGINS_DIR, userDir: opts.userDir ?? globalPaths().plugins });
  const current = enabledFromSettings(opts.scope === "project" ? opts.projectDir : undefined);
  const plugin = found.find((p) => p.name === name);
  if (plugin === undefined && !(!enable && current.includes(name))) {
    throw new AiveError(
      "PLUGIN_UNKNOWN",
      `No plugin named "${name}".${didYouMean(name, found.map((p) => p.name))}`,
      "`aive plugins list` shows the plugins that are installed.",
    );
  }
  if (enable && plugin !== undefined) {
    if (plugin.manifest === undefined) {
      throw new AiveError(
        "PLUGIN_INVALID",
        `Plugin "${name}" cannot be enabled: ${plugin.error ?? "its manifest is invalid"}.`,
        `Fix the plugin at "${plugin.dir}" (see SPEC.md §4 for the manifest format), then enable it again.`,
        { plugin: name, dir: plugin.dir },
      );
    }
    const coreVersion = opts.coreVersion ?? CORE_VERSION;
    if (!semver.satisfies(coreVersion, plugin.manifest.core)) {
      throw new AiveError(
        "PLUGIN_INCOMPATIBLE",
        `Plugin "${name}" cannot be enabled: ${incompatibleReason(plugin.manifest.core, coreVersion)}.`,
        "Install a version of the plugin that matches this aive, or upgrade aive.",
        { plugin: name, core: plugin.manifest.core, coreVersion },
      );
    }
  }
  const next = enable ? (current.includes(name) ? [...current] : [...current, name]) : current.filter((n) => n !== name);
  setSetting("plugins.enabled", next, { scope: opts.scope, projectDir: opts.projectDir });
}

/** Adds `name` to `plugins.enabled` in the given scope (deduped, order kept). Refuses invalid and incompatible plugins. */
export async function enablePlugin(name: string, opts: ToggleOpts): Promise<void> {
  await toggle(name, true, opts);
}

/** Removes `name` from `plugins.enabled` in the given scope. Its files stay on disk. */
export async function disablePlugin(name: string, opts: ToggleOpts): Promise<void> {
  await toggle(name, false, opts);
}

/**
 * Installs a local plugin folder by copying it into the user plugins dir after validating its
 * manifest. Refuses to overwrite a user plugin or shadow a built-in one. The plugin starts disabled.
 */
export async function addPlugin(sourceDir: string, opts: { userDir?: string; builtinDir?: string; coreVersion?: string } = {}): Promise<PluginStatus> {
  const userDir = opts.userDir ?? globalPaths().plugins;
  const builtinDir = opts.builtinDir ?? BUILTIN_PLUGINS_DIR;
  const src = path.resolve(sourceDir);
  const invalid = (why: string): AiveError =>
    new AiveError("PLUGIN_INVALID", `"${src}" is not a valid aive plugin: ${why}.`, "Fix the plugin folder (see SPEC.md §4 for the manifest format) and try again.", { dir: src });

  if (statKind(src) !== "dir") throw invalid("the folder does not exist");
  const { raw, error } = await readManifestFile(src);
  if (error !== undefined) throw invalid(error);
  const { manifest, problems } = validateManifest(raw, src);
  if (manifest === undefined) throw invalid(problems.join("; "));

  const name = manifest.name;
  if (statKind(path.join(builtinDir, name)) !== undefined) {
    throw new AiveError("PLUGIN_EXISTS", `Cannot add "${name}": a built-in plugin with this name exists.`, `Rename the plugin (folder and "name" in ${MANIFEST_FILE}).`, { plugin: name });
  }
  const dest = path.join(userDir, name);
  if (statKind(dest) !== undefined) {
    throw new AiveError("PLUGIN_EXISTS", `Cannot add "${name}": a user plugin with this name is already installed at "${dest}".`, "Remove the installed folder first if you want to replace it.", { plugin: name, dir: dest });
  }

  const tmp = path.join(userDir, `.${name}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    await fs.promises.mkdir(userDir, { recursive: true });
    await fs.promises.cp(src, tmp, { recursive: true, filter: (from) => path.basename(from) !== ".git" });
    await renameWithRetry(tmp, dest);
  } catch (err) {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw new AiveError("PLUGIN_INSTALL_FAILED", `Could not copy plugin "${name}" to "${dest}": ${errMsg(err)}.`, "Check that the folder is readable and that you can write to the aive plugins folder.", { plugin: name, dir: dest });
  }
  const added = (await discoverPlugins({ builtinDir, userDir })).find((p) => p.source === "user" && p.name === name);
  if (added === undefined) throw invalid("it was copied but cannot be found afterwards");
  return baseStatus(added, opts.coreVersion ?? CORE_VERSION);
}
