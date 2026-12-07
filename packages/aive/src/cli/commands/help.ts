/** `aive help [command]`. */
import { AiveError } from "../../core/errors.ts";
import { didYouMean } from "../../core/suggest.ts";
import { parseCommandArgs } from "../args.ts";
import type { CliContext, CoreCommand } from "./shared.ts";

const USAGE = "aive help [command]";

/** Text and data of `aive help` (no argument): every command with its summary. */
export function overview(ctx: CliContext): { data: unknown; text: string } {
  const all = ctx.allCommands();
  const width = Math.max(...all.map((c) => c.name.length));
  const section = (title: string, kind: string): string[] => {
    const rows = all.filter((c) => c.kind === kind);
    return rows.length === 0 ? [] : ["", `${title}:`, ...rows.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`)];
  };
  const text = [
    "aive — an AI-first video editor you drive from the command line.",
    "",
    "Usage: aive <command> [options]",
    ...section("Commands", "core"),
    ...section("Plugin commands", "plugin"),
    ...section("Coming in later phases", "later"),
    "",
    "Options for every command: --json (machine-readable output), --project-dir <dir>, --help",
    "Also: aive --version. `aive help <command>` shows the usage of one command.",
  ].join("\n");
  return { data: { commands: all.map(({ name, summary, kind }) => ({ name, summary, kind })) }, text };
}

/** Text and data for one command's usage. */
export function usageOf(ctx: CliContext, name: string): { data: unknown; text: string } {
  const all = ctx.allCommands();
  const c = all.find((x) => x.name === name);
  if (c === undefined) {
    throw new AiveError("UNKNOWN_COMMAND", `Unknown command "${name}".${didYouMean(name, all.map((x) => x.name))}`, "`aive help` lists all commands.");
  }
  return { data: { name: c.name, summary: c.summary, usage: c.usage }, text: `${c.summary}\n\nUsage:\n${c.usage.split("\n").map((l) => (l.startsWith("aive") ? `  ${l}` : l)).join("\n")}` };
}

/** The `help` command. */
export const helpCommand: CoreCommand = {
  name: "help",
  summary: "Show all commands, or the usage of one",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, {}, USAGE, { max: 1 });
    const name = parsed.positionals[0];
    return name === undefined ? overview(ctx) : usageOf(ctx, name);
  },
};
