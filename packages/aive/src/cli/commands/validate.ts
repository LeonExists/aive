/** `aive validate`: check the project file and save a version for manual edits. */
import { readProjectRaw } from "../../core/project.ts";
import { formatIssues, validateProject } from "../../core/validate.ts";
import { parseCommandArgs, stringOption } from "../args.ts";
import { plural, requireProject, saveManualEdit, validationError, validationOpts, type CoreCommand } from "./shared.ts";

const USAGE = "aive validate [-m <message>] [--why <reason>]";

/** The `validate` command. */
export const validateCommand: CoreCommand = {
  name: "validate",
  summary: "Check the project file; saves a version if you edited it by hand",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { message: { type: "string", short: "m" }, why: { type: "string" } }, USAGE);
    const dir = requireProject(ctx);
    ctx.settings(); // a malformed settings file is reported as itself, not as a failing plugin
    const result = await validateProject(await readProjectRaw(dir), validationOpts(ctx));
    if (!result.ok) throw validationError(result.errors, result.warnings);
    const message = stringOption(parsed, "message");
    const why = stringOption(parsed, "why");
    const saved = await saveManualEdit(dir, message, why);
    const lines = [result.warnings.length === 0 ? "Project is valid." : `Project is valid, with ${plural(result.warnings.length, "warning")}:`];
    if (result.warnings.length > 0) lines.push("", formatIssues(result.warnings));
    if (saved !== null) lines.push("", `Saved v${saved.n}: ${saved.message}`);
    const ignored = saved === null && (message !== undefined || why !== undefined);
    if (ignored) lines.push("", "No change; message not recorded.");
    const data = { valid: true, errors: [], warnings: result.warnings, saved: saved === null ? null : { version: saved.n, message: saved.message }, ...(ignored ? { messageRecorded: false } : {}) };
    return { data, text: lines.join("\n") };
  },
};
