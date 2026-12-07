/** `aive frames <times|range@rate>`: pictures of the edited result, for checking work. */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { formatTime, frameAt, frameCount, parseRange, parseTime, timelineDuration } from "../../core/timeline.ts";
import { flag, numberOption, parseCommandArgs, stringOption } from "../args.ts";
import { displayPath, plural, prepareProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive frames <t1,t2,…|a-b@rate> [--width <px>] [--out <dir>]";
/** Most pictures one call may make. */
export const MAX_FRAMES = 300;

/** Turns `t1,t2,…` or `a-b@rate` into times. Throws USAGE/TIME_INVALID/RANGE_INVALID errors. */
export async function parseFrameSpec(spec: string): Promise<number[]> {
  const at = spec.lastIndexOf("@");
  if (at === -1) return spec.split(",").map((s) => parseTime(s.trim()));
  const [a, b] = parseRange(spec.slice(0, at));
  const rate = Number(spec.slice(at + 1));
  const { sampleRange } = await import("../../compositor/frames.ts");
  return sampleRange(a, b, rate, MAX_FRAMES);
}

/** The `frames` command. */
export const framesCommand: CoreCommand = {
  name: "frames",
  summary: "Render pictures of the edited result at given times",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { width: { type: "string" }, out: { type: "string" }, grid: { type: "boolean" } }, USAGE, { min: 1, max: 1 });
    if (flag(parsed, "grid")) throw new AiveError("NOT_AVAILABLE", "`--grid` (contact sheets) comes in Phase 2.", "Request the frames without --grid; each is a separate PNG.");
    const times = await parseFrameSpec(parsed.positionals[0]!);
    if (times.length === 0) throw new AiveError("NO_FRAMES", "That spec produces no frames.", "Give at least one time, e.g. `aive frames 0.5,12.4`, or a range like `0-10@2`.");
    if (times.length > MAX_FRAMES) {
      throw new AiveError("TOO_MANY_FRAMES", `That would render ${times.length} frames; the limit is ${MAX_FRAMES} per call.`, "Lower the rate or shorten the range, or make several calls.", { requested: times.length, max: MAX_FRAMES });
    }
    const width = numberOption(parsed, "width", USAGE, { integer: true, min: 0 }) ?? (ctx.settings().get("frames.width") as number);
    const outArg = stringOption(parsed, "out");

    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const { renderFrames } = await import("../../compositor/frames.ts");
    const rendered = await renderFrames(dir, project, times, { width, ...(outArg === undefined ? {} : { outDir: path.resolve(ctx.cwd, outArg) }) });
    const timeline = timelineDuration(project);
    // Same frame grid as the render: the output has frameCount(timeline) frames (the last clip edge rounds to a frame).
    const totalFrames = frameCount(timeline, project.output.fps);
    const frames = rendered.map((r) => {
      const frame = frameAt(r.t, project.output.fps);
      return { t: r.t, frame, path: r.path, beyondEnd: frame >= totalFrames };
    });
    const lines = frames.map((f) => `${formatTime(f.t)}  frame ${f.frame}  ${displayPath(ctx, dir, f.path)}`);
    const beyond = frames.filter((f) => f.beyondEnd).length;
    if (beyond > 0) lines.push(`warning: ${plural(beyond, "frame")} past the end of the timeline (${formatTime(timeline)}); ${beyond === 1 ? "it shows" : "they show"} only the background.`);
    return { data: { timeline, frames, warnings, manualEditVersion }, text: lines.join("\n") };
  },
};
