/** `aive settings list|get|set|unset|explain`. */
import { AiveError } from "../../core/errors.ts";
import { explainSetting, setSetting, unsetSetting } from "../../core/settings.ts";
import { flag, parseCommandArgs, usageError } from "../args.ts";
import { formatValue, requireProject, type CoreCommand } from "./shared.ts";

const USAGE = [
  "aive settings list",
  "aive settings get <key>",
  "aive settings set <key> <value> [--project]",
  "aive settings unset <key> [--project]",
  "aive settings explain <key>",
  "(without --project, set and unset change your global settings)",
].join("\n");

/** The `settings` command. */
export const settingsCommand: CoreCommand = {
  name: "settings",
  summary: "Show and change settings (list, get, set, unset, explain)",
  usage: USAGE,
  async run(args, ctx) {
    const [sub, ...rest] = args;
    if (sub === undefined) throw usageError("Missing subcommand.", USAGE);
    const parsed = parseCommandArgs(rest, { project: { type: "boolean" } }, USAGE, { max: 2 });
    const [key, value] = parsed.positionals;
    const needKey = (): string => {
      if (key === undefined) throw usageError(`\`aive settings ${sub}\` needs a setting key.`, USAGE);
      return key;
    };
    const scope = flag(parsed, "project") ? "project" : "global";
    const extraDefs = ctx.extraDefs();
    const scopeOpts = { scope, extraDefs, ...(scope === "project" ? { projectDir: requireProject(ctx) } : {}) } as const;
    switch (sub) {
      case "list": {
        const all = ctx.settings().all();
        const width = Math.max(...all.map((s) => s.key.length));
        const text = all.map((s) => `${s.key.padEnd(width)}  ${formatValue(s.value)}${s.source === "default" ? "" : `  (${s.source})`}`).join("\n");
        return {
          data: {
            settings: all.map((s) => ({
              key: s.key, value: s.value, source: s.source, explain: s.def.explain, type: s.def.type,
              ...(s.def.enum === undefined ? {} : { allowed: s.def.enum }),
              ...(s.def.min === undefined ? {} : { min: s.def.min }),
              ...(s.def.max === undefined ? {} : { max: s.def.max }),
            })),
          },
          text,
        };
      }
      case "get": {
        const r = ctx.settings().resolve(needKey());
        return { data: { key: r.key, value: r.value, source: r.source }, text: formatValue(r.value) };
      }
      case "set": {
        if (value === undefined) throw usageError("`aive settings set` needs a key and a value.", USAGE);
        const r = setSetting(needKey(), value, scopeOpts);
        return { data: { key: r.key, value: r.value, scope }, text: `${r.key} = ${formatValue(r.value)} (${scope})` };
      }
      case "unset": {
        unsetSetting(needKey(), scopeOpts);
        return { data: { key, scope }, text: `${key} reset to its default in ${scope} settings` };
      }
      case "explain": {
        const e = explainSetting(needKey(), { extraDefs, ...(ctx.projectDir === undefined ? {} : { projectDir: ctx.projectDir }) });
        const lines = [
          `${e.key}: ${e.explain}`,
          `  current: ${formatValue(e.value)} (${e.source})`,
          `  default: ${formatValue(e.default)}`,
          `  type: ${e.type}${e.allowed === undefined ? "" : `, one of: ${e.allowed.join(", ")}`}${e.min === undefined ? "" : `, min ${e.min}`}${e.max === undefined ? "" : `, max ${e.max}`}`,
          `  change it: aive settings set ${e.key} <value>`,
        ];
        return { data: e, text: lines.join("\n") };
      }
      default:
        throw new AiveError("USAGE", `Unknown settings subcommand "${sub}".`, `Usage:\n${USAGE}`);
    }
  },
};
