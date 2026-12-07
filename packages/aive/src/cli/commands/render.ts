/** `aive render`: export the timeline to a video file. */
import path from "node:path";
import { projectPaths } from "../../core/paths.ts";
import { coerceSetting } from "../../core/settings.ts";
import { formatTime, parseRange } from "../../core/timeline.ts";
import { currentVersion } from "../../core/versions.ts";
import type { EncodeQuality, EncoderKind } from "../../engine/encoders.ts";
import { renderProject } from "../../render/render.ts";
import { parseCommandArgs, stringOption } from "../args.ts";
import { displayPath, prepareProject, type CliContext, type CoreCommand } from "./shared.ts";

const USAGE = "aive render [--range a-b] [--out <file>] [--encoder auto|nvenc|videotoolbox|qsv|cpu] [--codec h264|h265] [--quality high|medium|draft] [--preset youtube]";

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
    // the settings' enums hold exactly these values (checked by coerceSetting / the settings loader)
    const encoder = (checkChoice(ctx, "render.encoder", stringOption(parsed, "encoder")) ?? ctx.settings().get("render.encoder")) as "auto" | EncoderKind;
    const codec = (checkChoice(ctx, "render.codec", stringOption(parsed, "codec")) ?? ctx.settings().get("render.codec")) as "h264" | "h265";
    const quality = (checkChoice(ctx, "render.quality", stringOption(parsed, "quality")) ?? ctx.settings().get("render.quality")) as EncodeQuality;
    const segmentSeconds = ctx.settings().get("render.segmentSeconds") as number;
    const threads = ctx.settings().get("render.threads") as number;

    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const preset = stringOption(parsed, "preset");
    if (preset !== undefined && preset !== "youtube" && preset !== project.output.preset) {
      ctx.log(`warning: export presets come in Phase 4; ignoring preset "${preset}" and rendering with the project's output settings.`);
    }
    const version = (await currentVersion(dir))?.n ?? 0;
    const outArg = stringOption(parsed, "out");
    const out = outArg === undefined ? path.join(projectPaths(dir).renders, `${path.basename(dir)}-v${version}.mp4`) : path.resolve(ctx.cwd, outArg);
    // Ctrl+C / termination: stop the render cleanly (children exit, temp files go) instead of dying mid-write
    const stop = new AbortController();
    const onSignal = (): void => stop.abort();
    const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? ["SIGBREAK" as const] : [])];
    for (const s of signals) process.on(s, onSignal);
    let result;
    try {
      result = await renderProject(dir, project, {
        ...(range === undefined ? {} : { range }), out, encoder, codec, quality, segmentSeconds, threads, signal: stop.signal,
        onProgress: (p) => {
          const seg = p.segments !== undefined && p.segments > 1 && p.segment !== undefined ? `, segment ${p.segment}/${p.segments}` : "";
          ctx.progress(`rendering ${Math.round(p.fraction * 100)}% (${p.phase}${seg})`);
        },
      });
    } finally {
      for (const s of signals) process.off(s, onSignal);
      ctx.progress(null);
    }
    if (result.encoderFallback) ctx.log(`warning: ${result.encoderFallback.from} failed (${result.encoderFallback.reason}); rendered with ${result.encoderFallback.to} instead.`);
    const seg = `, segments ${result.segments.total} (${result.segments.reused} reused)`;
    const text = `Rendered ${displayPath(ctx, dir, result.output)}: ${formatTime(result.duration)}, ${result.frames} frames, encoder ${result.encoder}${seg}`;
    return { data: { version, warnings, manualEditVersion, ...result }, text };
  },
};
