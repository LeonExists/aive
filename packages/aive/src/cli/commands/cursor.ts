/** `aive cursor`: where the user last clicked in the preview timeline. */
import { formatCursor, readCursor } from "../../preview/cursor.ts";
import { parseCommandArgs } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive cursor";

/** The `cursor` command. */
export const cursorCommand: CoreCommand = {
  name: "cursor",
  summary: "Show the timeline position the user clicked in the preview",
  usage: USAGE,
  async run(args, ctx) {
    parseCommandArgs(args, {}, USAGE);
    const cursor = await readCursor(requireProject(ctx));
    if (cursor === null) return { data: { cursor: null }, text: "No cursor yet — click the timeline in `aive preview`." };
    return { data: { cursor }, text: formatCursor(cursor) };
  },
};
