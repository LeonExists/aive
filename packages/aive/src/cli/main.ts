/**
 * The `aive` command line: parses the global flags, loads plugins and settings once,
 * and runs a core command or a plugin command. See SPEC.md §3.9.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AiveError, isAiveError } from "../core/errors.ts";
import { findProjectDir } from "../core/paths.ts";
import type { CliCommand } from "../core/plugin-api.ts";
import { CORE_SETTINGS, loadSettings, type Settings } from "../core/settings.ts";
import { closest } from "../core/suggest.ts";
import { CORE_VERSION } from "../core/version.ts";
import { loadPlugins, RESERVED_COMMANDS, type PluginHost } from "../plugins/host.ts";
import { CORE_COMMANDS, PLACEHOLDERS } from "./commands/index.ts";
import { overview, usageOf } from "./commands/help.ts";
import { withAbortOnSignals, type CliContext, type CommandInfo, type CoreCommand } from "./commands/shared.ts";
import { log, pluginProgress, printError, printResult, progress } from "./output.ts";

/** The global flags and the command line split into command and its arguments. */
interface Split {
  json: boolean;
  projectDir?: string;
  /** Flags before the command name (`--help`, `--version`). */
  before: string[];
  command?: string;
  rest: string[];
}

/**
 * Removes `--json` and `--project-dir <dir>` / `--project-dir=<dir>` from anywhere in the arguments and
 * splits off the command name. Stops at `--`. (`--project` is not global: it is the scope flag of `settings` and `plugins`.)
 */
export function splitArgs(argv: string[]): Split {
  const out: Split = { json: false, before: [], rest: [] };
  const value = (i: number, flagName: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new AiveError("USAGE", `${flagName} needs a folder.`, "Example: `aive --project-dir ./demo validate`.");
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    const target = out.command === undefined ? out.before : out.rest;
    if (tok === "--") {
      out.rest.push(...argv.slice(i));
      break;
    }
    const eq = /^--project-dir=(.*)$/.exec(tok);
    if (tok === "--json") out.json = true;
    else if (eq) out.projectDir = eq[1]!;
    else if (tok === "--project-dir") out.projectDir = value(i++, tok);
    else if (out.command === undefined && !tok.startsWith("-")) out.command = tok;
    else target.push(tok);
  }
  return out;
}

/** Package version from package.json (one level above `src/`). */
function packageVersion(): string {
  const file = fileURLToPath(new URL("../../package.json", import.meta.url));
  try {
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

/** The project folder at or above `start`, or undefined. */
function tryFindProject(start: string): string | undefined {
  try {
    return findProjectDir(start);
  } catch {
    return undefined;
  }
}

/**
 * Loads the plugins. A broken settings file must not block `aive settings set/unset` (the way to fix it),
 * so on a settings error the default plugin list is used. The error itself is reported by the first command
 * that reads settings; `warning` is the message for commands that never do (printed by `main` in that case only).
 */
async function loadHost(projectDir: string | undefined, reserved: string[]): Promise<{ host: PluginHost; warning?: string }> {
  const opts = { reservedCommands: reserved, log, progress: pluginProgress(), ...(projectDir === undefined ? {} : { projectDir }) };
  try {
    return { host: await loadPlugins(opts) };
  } catch (err) {
    if (!isAiveError(err) || !err.code.startsWith("SETTING")) throw err;
    const fallback = CORE_SETTINGS.find((d) => d.key === "plugins.enabled")!.default as string[];
    return { host: await loadPlugins({ ...opts, enabled: fallback }), warning: err.message };
  }
}

/** Runs the CLI with `argv` (without node and script) and returns the exit code. */
export async function main(argv: string[], cwd: string = process.cwd()): Promise<number> {
  let json = false;
  try {
    const split = splitArgs(argv);
    json = split.json;
    if (split.command === undefined && split.before.includes("--version")) {
      const version = packageVersion();
      printResult({ data: { version, core: CORE_VERSION }, text: `aive ${version} (plugin API ${CORE_VERSION})` }, json);
      return 0;
    }
    const startDir = path.resolve(cwd, split.projectDir ?? ".");
    const projectDir = tryFindProject(startDir);
    const coreByName = new Map<string, CoreCommand>(CORE_COMMANDS.map((c) => [c.name, c]));
    const reserved = [...new Set([...RESERVED_COMMANDS, ...coreByName.keys()])];
    const { host, warning } = await loadHost(projectDir, reserved);
    const pluginByName = new Map<string, CliCommand>(host.commands().map((c) => [c.name, c]));

    let settings: Settings | undefined;
    let settingsRead = false;
    /** Warns about a broken settings file when the command finished without ever reading settings. */
    const warnIfUnread = (): void => {
      if (warning !== undefined && !settingsRead) log(`warning: ${warning}`);
    };
    const ctx: CliContext = {
      cwd,
      startDir,
      ...(projectDir === undefined ? {} : { projectDir }),
      json,
      host,
      settings: () => {
        settingsRead = true;
        return (settings ??= loadSettings({ ...(projectDir === undefined ? {} : { projectDir }), extraDefs: host.settingDefs() }));
      },
      extraDefs: () => host.settingDefs(),
      allCommands: (): CommandInfo[] => [
        ...CORE_COMMANDS.map((c): CommandInfo => ({ name: c.name, summary: c.summary, usage: c.usage, kind: "core" })),
        ...[...pluginByName.values()].map((c): CommandInfo => ({ name: c.name, summary: c.summary, usage: c.usage, kind: "plugin" })),
        ...PLACEHOLDERS.filter((c) => !pluginByName.has(c.name)).map((c): CommandInfo => ({ name: c.name, summary: c.summary, usage: c.usage, kind: "later" })),
      ],
      log,
      progress,
      emit: (result) => printResult(result, json),
    };

    if (split.command === undefined) {
      printResult(overview(ctx), json);
      return 0;
    }
    const name = split.command;
    const core = coreByName.get(name);
    const plugin = pluginByName.get(name);
    const later = PLACEHOLDERS.find((c) => c.name === name);
    const wantsHelp = split.rest.includes("--help") || split.rest.includes("-h");
    if (core !== undefined) {
      const result = wantsHelp ? usageOf(ctx, name) : await core.run(split.rest, ctx);
      if (result !== null) printResult(result, json);
      warnIfUnread();
      return 0;
    }
    if (plugin !== undefined) {
      let result;
      try {
        result = await withAbortOnSignals((signal) => plugin.run(split.rest, host.context({ signal })));
      } finally {
        progress(null);
      }
      printResult(result, json);
      warnIfUnread();
      return 0;
    }
    if (later !== undefined) {
      await later.run(split.rest, ctx);
      return 0;
    }
    const disabled = host.plugins.find((p) => p.name === name && p.state === "disabled" && p.hooks.includes("cli"));
    if (disabled !== undefined) {
      // A plugin list set in the project's settings overrides the global one: enabling must happen there too.
      let scope = "";
      try {
        if (ctx.settings().resolve("plugins.enabled").source === "project") scope = " --project";
      } catch {
        // unreadable settings: the global form of the hint is still right
      }
      throw new AiveError("PLUGIN_DISABLED", `Unknown command "${name}".`, `Plugin ${name} provides this command but is disabled: \`aive plugins enable ${name}${scope}\``, { command: name, plugin: name });
    }
    const all = ctx.allCommands().map((c) => c.name);
    const guess = closest(name, all);
    throw new AiveError("UNKNOWN_COMMAND", `Unknown command "${name}".${guess === undefined ? "" : ` Did you mean \`${guess}\`?`}`, "`aive help` lists all commands.", { command: name, ...(guess === undefined ? {} : { didYouMean: guess }) });
  } catch (err) {
    return printError(err, json);
  }
}
