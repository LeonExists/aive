/** `aive undo [n]` / `aive undo --to <version>`: go back, recorded as a new version. */
import { currentVersion, restoreVersion, undo } from "../../core/versions.ts";
import { parseCommandArgs, stringOption, usageError } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive undo [n]  |  aive undo --to <version>";

/** Reads `3` or `v3` as a positive whole number, or throws USAGE. */
function wholeNumber(text: string, what: string): number {
  const n = Number(text.replace(/^v/i, ""));
  if (!Number.isInteger(n) || n < 1) throw usageError(`${what} must be a whole number of 1 or more, got "${text}".`, USAGE);
  return n;
}

/** The version `undo`/`restore` saved for an unsaved manual edit first: the one right before the new version, if any was added. */
function manualEditVersion(before: number, created: number): number | null {
  return created > before + 1 ? created - 1 : null;
}

/** The `undo` command. */
export const undoCommand: CoreCommand = {
  name: "undo",
  summary: "Undo the last n edits (default 1), or restore an older version",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { to: { type: "string" } }, USAGE, { max: 1 });
    const dir = requireProject(ctx);
    const before = (await currentVersion(dir))?.n ?? 0;
    const to = stringOption(parsed, "to");
    if (to !== undefined) {
      if (parsed.positionals.length > 0) throw usageError("Give either a step count or --to <version>, not both.", USAGE);
      const target = wholeNumber(to, "--to");
      const v = await restoreVersion(dir, target);
      const manual = manualEditVersion(before, v.n);
      return { data: { version: v.n, restored: target, manualEditVersion: manual }, text: `${manual === null ? "" : `Saved your manual edit as v${manual} first.\n`}Restored v${target} as the new version v${v.n}.` };
    }
    const steps = parsed.positionals[0] === undefined ? 1 : wholeNumber(parsed.positionals[0], "The number of steps");
    const v = await undo(dir, steps);
    const manual = manualEditVersion(before, v.n);
    return {
      data: { version: v.n, restored: v.restored ?? null, steps, manualEditVersion: manual },
      text: `${manual === null ? "" : `Saved your manual edit as v${manual} first.\n`}Undid ${steps} edit${steps === 1 ? "" : "s"}: the project is back to v${v.restored ?? "?"} (saved as v${v.n}).`,
    };
  },
};
