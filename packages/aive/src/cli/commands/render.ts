/** `aive render`: export the timeline to a video file. */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { projectPaths } from "../../core/paths.ts";
import { coerceSetting } from "../../core/settings.ts";
import { formatTime, parseRange } from "../../core/timeline.ts";
import type { Project } from "../../core/types.ts";
import { currentVersion } from "../../core/versions.ts";
import { parseCommandArgs, stringOption } from "../args.ts";
import { displayPath, prepareProject, type CliContext, type CoreCommand } from "./shared.ts";

const USAGE = "aive render [--range a-b] [--out <file>] [--encoder auto|nvenc|videotoolbox|qsv|cpu] [--codec h264|h265] [--quality high|medium|draft] [--preset youtube]";

/** Result of the render module (contract in PLAN.md, T8). */
interface RenderOutcome {
  output: string;
  duration: number;
  frames: number;
  encoder: unknown;
  segments?: { total: number; reused: number };
}

/** Options the render module takes. */
interface RenderCall {
  range?: [number, number];
  out?: string;
  encoder?: string;
  codec?: string;
  quality?: string;
  onProgress?(p: unknown): void;
}

type RenderFn = (projectDir: string, project: Project, opts: RenderCall) => Promise<RenderOutcome>;

/** Loads the render pipeline lazily; NOT_IMPLEMENTED while that module does not exist. */
async function loadRender(): Promise<RenderFn> {
  const spec = "../../render/render.ts";
  try {
    return ((await import(spec)) as { renderProject: RenderFn }).renderProject;
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND" && String((err as Error).message).replaceAll("\\", "/").includes("/render/render.ts");
    if (!missing) throw err;
    throw new AiveError("NOT_IMPLEMENTED", "Rendering is not built yet.", "render arrives with task T8; use `aive frames` to check the edit meanwhile.");
  }
}

/** A progress report as a fraction 0..1: accepts a number or `{ fraction }` / `{ progress }`. */
function fractionOf(p: unknown): number | undefined {
  if (typeof p === "number") return p;
  const o = p as { fraction?: unknown; progress?: unknown } | null;
  const f = o?.fraction ?? o?.progress;
  return typeof f === "number" ? f : undefined;
}

/** Checks a render option against the setting that has the same allowed values. */
function checkChoice(ctx: CliContext, key: string, raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : (coerceSetting(ctx.settings().resolve(key).def, raw) as string);
}

/** The `render` command. */
export const renderCommand: CoreCommand = {
  name: "render",
  summary: "Export the project to a video file",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, {
      range: { type: "string" }, out: { type: "string" }, encoder: { type: "string" }, codec: { type: "string" }, quality: { type: "string" }, preset: { type: "string" },
    }, USAGE);
    const rangeText = stringOption(parsed, "range");
    const range = rangeText === undefined ? undefined : parseRange(rangeText);
    const encoder = checkChoice(ctx, "render.encoder", stringOption(parsed, "encoder")) ?? (ctx.settings().get("render.encoder") as string);
    const codec = checkChoice(ctx, "render.codec", stringOption(parsed, "codec")) ?? (ctx.settings().get("render.codec") as string);
    const quality = checkChoice(ctx, "render.quality", stringOption(parsed, "quality")) ?? (ctx.settings().get("render.quality") as string);

    // Fail before touching the project when rendering is not available at all.
    const renderProject = await loadRender();
    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const preset = stringOption(parsed, "preset");
    if (preset !== undefined && preset !== "youtube" && preset !== project.output.preset) {
      ctx.log(`warning: export presets come in Phase 4; ignoring preset "${preset}" and rendering with the project's output settings.`);
    }
    const version = (await currentVersion(dir))?.n ?? 0;
    const outArg = stringOption(parsed, "out");
    const out = outArg === undefined ? path.join(projectPaths(dir).renders, `${path.basename(dir)}-v${version}.mp4`) : path.resolve(ctx.cwd, outArg);
    let result: RenderOutcome;
    try {
      result = await renderProject(dir, project, {
        ...(range === undefined ? {} : { range }), out, encoder, codec, quality,
        onProgress: (p) => {
          const f = fractionOf(p);
          if (f !== undefined) ctx.progress(`rendering ${Math.round(f * 100)}%`);
        },
      });
    } finally {
      ctx.progress(null);
    }
    const encoderName = typeof result.encoder === "string" ? result.encoder : ((result.encoder as { name?: string } | null)?.name ?? "unknown");
    const seg = result.segments === undefined ? "" : `, segments ${result.segments.total} (${result.segments.reused} reused)`;
    const text = `Rendered ${displayPath(ctx, dir, result.output)}: ${formatTime(result.duration)}, ${result.frames} frames, encoder ${encoderName}${seg}`;
    return { data: { version, warnings, manualEditVersion, ...result }, text };
  },
};
