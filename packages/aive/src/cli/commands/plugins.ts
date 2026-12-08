/** `aive plugins list|enable|disable|add`. */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { addPlugin, disablePlugin, enablePlugin } from "../../plugins/host.ts";
import { flag, parseCommandArgs, usageError } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = [
  "aive plugins list",
  "aive plugins enable <name> [--project]",
  "aive plugins disable <name> [--project]",
  "aive plugins add <folder>",
  "(without --project, enable and disable change your global settings)",
].join("\n");

/** The `plugins` command. */
export const pluginsCommand: CoreCommand = {
  name: "plugins",
  summary: "List, enable, disable and add plugins",
  usage: USAGE,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    if (sub === undefined) throw usageError("Missing subcommand.", USAGE);
    const parsed = parseCommandArgs(rest, { project: { type: "boolean" } }, USAGE, { max: 1 });
    const arg = parsed.positionals[0];
    const need = (what: string): string => {
      if (arg === undefined) throw usageError(`\`aive plugins ${sub}\` needs ${what}.`, USAGE);
      return arg;
    };
    const scope = flag(parsed, "project") ? "project" : "global";
    const toggleOpts = { scope, ...(scope === "project" ? { projectDir: requireProject(ctx) } : {}) } as const;
    switch (sub) {
      case "list": {
        const plugins = ctx.host.plugins;
        if (plugins.length === 0) return { data: { plugins: [] }, text: "No plugins installed." };
        const w = (f: (p: (typeof plugins)[number]) => string): number => Math.max(...plugins.map((p) => f(p).length));
        const [wn, wv, ws] = [w((p) => p.name), w((p) => p.version), w((p) => p.state)];
        const text = plugins
          .map((p) => `${p.name.padEnd(wn)}  ${p.version.padEnd(wv)}  ${p.state.padEnd(ws)}  ${p.source === "builtin" ? "built-in" : "user    "}  ${p.description}${p.reason === undefined ? "" : `\n${" ".repeat(wn + 2)}reason: ${p.reason}`}`)
          .join("\n");
        const skills = ctx.host.skills(); // enabled plugins only
        const data = plugins.map(({ name, version, description, source, state, reason, hooks, dir }) => ({
          name, version, description, source, state, reason: reason ?? null, hooks, dir, skills: skills.filter((k) => k.plugin === name).map((k) => k.dir),
        }));
        return { data: { plugins: data }, text };
      }
      case "enable":
        await enablePlugin(need("a plugin name"), toggleOpts);
        return { data: { name: arg, enabled: true, scope }, text: `Enabled ${arg} (${scope}). It is active from the next command.` };
      case "disable":
        await disablePlugin(need("a plugin name"), toggleOpts);
        return { data: { name: arg, enabled: false, scope }, text: `Disabled ${arg} (${scope}). Its files stay on disk.` };
      case "add": {
        const status = await addPlugin(path.resolve(ctx.cwd, need("a plugin folder")));
        return {
          data: { name: status.name, version: status.version, state: status.state, dir: status.dir },
          text: `Added plugin ${status.name} ${status.version} (${status.dir}).\nIt is not switched on yet: run \`aive plugins enable ${status.name}\`.`,
        };
      }
      default:
        throw new AiveError("USAGE", `Unknown plugins subcommand "${sub}".`, `Usage:\n${USAGE}`);
    }
  },
};
