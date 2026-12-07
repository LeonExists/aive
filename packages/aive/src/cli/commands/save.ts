/** `aive save -m <message>`: save the current project file as a version. */
import { currentVersion, saveVersion } from "../../core/versions.ts";
import { parseCommandArgs, stringOption, usageError } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive save -m <message> [--why <reason>]";

/** The `save` command. */
export const saveCommand: CoreCommand = {
  name: "save",
  summary: "Save the project as a new version",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { message: { type: "string", short: "m" }, why: { type: "string" } }, USAGE);
    const message = stringOption(parsed, "message");
    if (message === undefined || message.trim() === "") throw usageError("A message is required: -m <message>.", USAGE);
    const dir = requireProject(ctx);
    const why = stringOption(parsed, "why");
    const saved = await saveVersion(dir, { message, ...(why === undefined ? {} : { why }), source: "cli" });
    if (saved === null) {
      const latest = await currentVersion(dir);
      return { data: { saved: false, version: latest?.n ?? null }, text: `No change: the project file is identical to v${latest?.n ?? 0}.` };
    }
    return { data: { saved: true, version: saved.n, message }, text: `Saved v${saved.n}: ${message}` };
  },
};
