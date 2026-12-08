/**
 * Contract between the aive core and plugins, see SPEC.md §4.
 *
 * A plugin is a folder with `aive-plugin.json` (a {@link PluginManifest}) and a
 * main module (default `index.ts`) whose default export is an {@link AivePlugin}.
 */
import type { Issue, Project } from "./types.ts";
import type { ValidationResult } from "./validate.ts";

/** Hook names a plugin may declare (initial set from SPEC.md §4). */
export const HOOK_NAMES = [
  "import",
  "analyze",
  "validate",
  "render.frame",
  "render.audio",
  "export",
  "preview",
  "cli",
] as const;

/** One hook name. */
export type HookName = (typeof HOOK_NAMES)[number];

/** Contents of `aive-plugin.json`. Paths are relative to the plugin folder. */
export interface PluginManifest {
  name: string;
  version: string;
  /** Semver range of the core version this plugin needs, e.g. "^1.0.0". */
  core: string;
  description: string;
  /** Main module, default "index.ts". */
  main?: string;
  /** JSON Schema for this plugin's blocks (`{ "plugin": "<name>", … }`) in the project file. */
  schema?: string;
  /** Plugin settings with defaults and explanations (array of setting definitions). */
  settings?: string;
  /** Claude skill folders this plugin ships. */
  skills?: string[];
  /** Visual component folders. */
  components?: string[];
  /** Preset folders. */
  presets?: string[];
  /** Hooks the plugin implements. */
  hooks?: HookName[];
}

/** Context passed to every hook. */
export interface PluginContext {
  /** Absolute path of the project folder, when a project is open. */
  projectDir?: string;
  /** Read a resolved setting value (core or plugin setting). */
  setting(key: string): unknown;
  /** Validates a project document with every enabled plugin's checks (what `aive validate` does). Provided by the host. */
  validate?(doc: unknown): Promise<ValidationResult>;
}

/** Result of a CLI command: data for `--json`, text for humans. */
export interface CommandResult {
  data: unknown;
  text: string;
}

/** A CLI subcommand. Plugins register these through the `cli` hook. */
export interface CliCommand {
  /** Command path, e.g. "cut" (invoked as `aive cut …`). */
  name: string;
  /** One-line summary for `aive help`. */
  summary: string;
  /** Usage text, e.g. "aive cut trim <clip> [--in s] [--out s]". */
  usage: string;
  /** Run with the arguments after the command name. Throw AiveError on user errors. */
  run(args: string[], ctx: PluginContext): Promise<CommandResult>;
}

/** What a plugin's main module exports (as default). All hooks are optional. */
export interface AivePlugin {
  /** Extra checks on the whole project, beyond the plugin's JSON Schema. */
  validate?(project: Project, ctx: PluginContext): Issue[] | Promise<Issue[]>;
  /** CLI subcommands. */
  cli?: CliCommand[];
}
