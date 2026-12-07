/** `aive new <name>`: create a project folder. */
import path from "node:path";
import { newProject } from "../../core/scaffold.ts";
import { numberOption, parseCommandArgs, stringOption } from "../args.ts";
import type { CoreCommand } from "./shared.ts";

const USAGE = "aive new <name> [--dir <parent>] [--width <px>] [--height <px>] [--fps <n>]";

/** The `new` command. */
export const newCommand: CoreCommand = {
  name: "new",
  summary: "Create a new project folder",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { dir: { type: "string" }, width: { type: "string" }, height: { type: "string" }, fps: { type: "string" } }, USAGE, { min: 1, max: 1 });
    const name = parsed.positionals[0]!;
    const width = numberOption(parsed, "width", USAGE, { integer: true, min: 1 });
    const height = numberOption(parsed, "height", USAGE, { integer: true, min: 1 });
    const fps = numberOption(parsed, "fps", USAGE, { min: 1 });
    const parent = path.resolve(ctx.cwd, stringOption(parsed, "dir") ?? ".");
    const dir = await newProject(parent, name, { ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }), ...(fps === undefined ? {} : { fps }) });
    const cd = path.relative(ctx.cwd, dir);
    const where = cd === "" || cd.startsWith("..") || path.isAbsolute(cd) ? dir : cd;
    const text = [
      `Created project "${name}" in ${dir}`,
      "",
      "Next steps:",
      `  cd ${where}`,
      "  aive import <video files>   add your footage",
      "  aive cut rough <media> <a-b,c-d>   make a rough cut",
      "  aive preview                watch it in the browser",
    ].join("\n");
    return { data: { name, dir }, text };
  },
};
