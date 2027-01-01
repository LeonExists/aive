/** `aive frames [--media <id>] <times|range@rate>`: pictures of the edited result (or of a source file), for looking at footage and checking work. */
import path from "node:path";
import { AiveError } from "../../core/errors.ts";
import { readProject } from "../../core/project.ts";
import { projectPaths } from "../../core/paths.ts";
import { currentVersion } from "../../core/versions.ts";
import { activeAtFrame, formatTime, frameAt, frameCount, parseRange, parseTime, sourceTimeAtFrame, timelineDuration } from "../../core/timeline.ts";
import { flag, numberOption, parseCommandArgs, stringOption } from "../args.ts";
import { displayPath, plural, prepareProject, requireProject, type CoreCommand } from "./shared.ts";
import { sheetLabel, sheetLabelPrecision } from "../../compositor/sheet.ts";

const USAGE = [
  "aive frames <t1,t2,…|a-b@rate> [--width <px>] [--out <dir>]",
  "aive frames --media <id> <t1,t2,…|a-b@rate> [--width <px>] [--out <dir>]",
  "aive frames --grid [--cols N] [--rows M] [--cell-width <px>] [--max-tokens N] <t1,t2,…|a-b@rate> [--out <dir>]",
  "aive frames --grid --media <id> [--cols N] [--rows M] [--cell-width <px>] <t1,t2,…|a-b@rate> [--out <dir>]",
  "(without --media the times are timeline times; with it they are source times of that media)",
].join("\n");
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

/** Parses a grid spec like "4x4" into `{ columns, rows }`. */
function parseGridSpec(spec: string): { columns: number; rows: number } {
  const m = /^(\d+)[xX](\d+)$/.exec(spec.trim());
  if (!m) {
    throw new AiveError(
      "SETTING_INVALID",
      `Grid "${spec}" is not a valid grid size (use "CxR", e.g. "4x4").`,
      `Fix the vision.grid setting or pass --cols and --rows.`,
    );
  }
  const cols = parseInt(m[1]!, 10);
  const rows = parseInt(m[2]!, 10);
  if (cols < 1 || cols > 8 || rows < 1 || rows > 8) {
    throw new AiveError("SETTING_INVALID", `Grid "${spec}" is out of range (each dimension must be 1–8).`, "Use a grid like 4x4 or 3x3.");
  }
  return { columns: cols, rows: rows };
}

/** The `frames` command. */
export const framesCommand: CoreCommand = {
  name: "frames",
  summary: "Render pictures of the edit (or of a source file with --media) at given times",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(
      args,
      {
        width: { type: "string" },
        out: { type: "string" },
        grid: { type: "boolean" },
        media: { type: "string" },
        cols: { type: "string" },
        rows: { type: "string" },
        "cell-width": { type: "string" },
        "max-tokens": { type: "string" },
      },
      USAGE,
      { min: 1, max: 1 },
    );

    const useGrid = flag(parsed, "grid");

    // --width is incompatible with --grid
    if (useGrid && parsed.values["width"] !== undefined) {
      throw new AiveError("USAGE", "--width is not compatible with --grid; use --cell-width instead.", USAGE);
    }

    const times = await parseFrameSpec(parsed.positionals[0]!);
    if (times.length === 0) throw new AiveError("NO_FRAMES", "That spec produces no frames.", "Give at least one time, e.g. `aive frames 0.5,12.4`, or a range like `0-10@2`.");
    if (times.length > MAX_FRAMES) {
      throw new AiveError("TOO_MANY_FRAMES", `That would render ${times.length} frames; the limit is ${MAX_FRAMES} per call.`, "Lower the rate or shorten the range, or make several calls.", { requested: times.length, max: MAX_FRAMES });
    }

    const outArg = stringOption(parsed, "out");
    const media = stringOption(parsed, "media");

    // ── Grid / contact-sheet mode ────────────────────────────────────────────
    if (useGrid) {
      const settings = ctx.settings();
      const gridSpec = settings.get("vision.grid") as string;
      const defaultCellWidth = settings.get("vision.cellWidth") as number;
      const tokenBudget = settings.get("vision.tokenBudget") as number;

      const colsOpt = numberOption(parsed, "cols", USAGE, { integer: true, min: 1 });
      const rowsOpt = numberOption(parsed, "rows", USAGE, { integer: true, min: 1 });
      const cellWidthOpt = numberOption(parsed, "cell-width", USAGE, { integer: true, min: 96 });
      const maxTokensOpt = numberOption(parsed, "max-tokens", USAGE, { integer: true, min: 1 });

      // Parse grid: --cols alone keeps rows from setting, --rows alone keeps cols
      const specGrid = parseGridSpec(gridSpec);
      const columns = colsOpt ?? specGrid.columns;
      const rows = rowsOpt ?? specGrid.rows;
      if (columns < 1 || columns > 8 || rows < 1 || rows > 8) {
        throw new AiveError("USAGE", `Grid must be at most 8×8, got ${columns}×${rows}.`, "Lower --cols and --rows.");
      }
      const cellWidth = cellWidthOpt ?? defaultCellWidth;

      if (media !== undefined) {
        const dir = requireProject(ctx);
        const project = await readProject(dir);
        const ref = project.media[media];
        if (!ref) {
          throw new AiveError("MEDIA_UNKNOWN", `The project does not list media "${media}".`,
            `Media ids: ${Object.keys(project.media).join(", ") || "none yet; run \`aive import <file>\`"}.`, { media });
        }
        const sheetsDir = outArg !== undefined ? path.resolve(ctx.cwd, outArg) : projectPaths(dir).frames;
        const { renderSourceFrameImages } = await import("../../compositor/frames.ts");
        const images = await renderSourceFrameImages(dir, project, media, times, { width: cellWidth });
        const { renderContactSheets } = await import("../../compositor/sheet.ts");
        const precision = sheetLabelPrecision(images.map((f) => f.t));
        const mediaName = path.basename(ref.path);
        const sheetFrames = images.map((img) => ({ t: img.t, image: img.image }));
        // Cap to maxTokens if given
        const cappedFrames = capFrames(sheetFrames, maxTokensOpt, columns, rows);
        const sheets = await renderContactSheets(cappedFrames.frames, {
          columns, rows, cellWidth, outDir: sheetsDir, baseName: `${media}-grid`,
          title: (cells) => {
            const first = cells[0];
            const last = cells[cells.length - 1];
            const range = first && last ? ` · source time ${sheetLabel(first.t, precision)}–${sheetLabel(last.t, precision)}` : "";
            return `${media} (${mediaName})${range}`;
          },
        });
        const text = formatSheetLines(sheets, (s, si) => `sheet ${si + 1}/${sheets.length}  ${s.cells.length} ${s.cells.length === 1 ? "frame" : "frames"}  ${sheetRange(s, precision)}  ~${s.tokens} tokens  ${displayPath(ctx, dir, s.path)}`);
        const totalTokens = sheets.reduce((sum, s) => sum + s.tokens, 0);
        const overBudget = totalTokens > tokenBudget;
        if (overBudget) ctx.log(`note: total tokens (${totalTokens}) exceeds vision.tokenBudget (${tokenBudget}); split the call or raise the budget.`);
        if (cappedFrames.skipped > 0) ctx.log(`note: ${cappedFrames.skipped} frame(s) omitted to stay within --max-tokens ${maxTokensOpt}; use a later time range to continue.`);
        return { data: { media, sheets, totalTokens, overBudget }, text };
      }

      // Timeline grid mode
      const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
      const sheetsDir = outArg !== undefined ? path.resolve(ctx.cwd, outArg) : projectPaths(dir).frames;
      const { renderFrameImages } = await import("../../compositor/frames.ts");
      const images = await renderFrameImages(dir, project, times, { width: cellWidth });
      const { renderContactSheets } = await import("../../compositor/sheet.ts");
      const precision = sheetLabelPrecision(images.map((f) => f.t));

      // Cap to maxTokens if given
      const cappedFrames = capFrames(images.map((img) => ({ t: img.t, image: img.image })), maxTokensOpt, columns, rows);

      // Version for the title
      const version = await currentVersion(dir);
      const vStr = version ? `v${version.n}` : "project";
      const timeline = timelineDuration(project);
      const totalFrames = frameCount(timeline, project.output.fps);

      const sheets = await renderContactSheets(cappedFrames.frames, {
        columns, rows, cellWidth, outDir: sheetsDir, baseName: "grid",
        title: (cells) => {
          const first = cells[0];
          const last = cells[cells.length - 1];
          const range = first && last ? ` · ${sheetLabel(first.t, precision)}–${sheetLabel(last.t, precision)}` : "";
          return `timeline ${vStr}${range}`;
        },
      });

      // Past-the-end warning in grid mode
      const beyondEnd = cappedFrames.frames.filter((f) => {
        const fr = frameAt(f.t, project.output.fps);
        return fr >= totalFrames;
      });
      if (beyondEnd.length > 0) {
        ctx.log(`warning: ${plural(beyondEnd.length, "frame")} past the end of the timeline (${formatTime(timeline)}); ${beyondEnd.length === 1 ? "it shows" : "they show"} only the background.`);
      }

      const text = formatSheetLines(sheets, (s, si) => `sheet ${si + 1}/${sheets.length}  ${s.cells.length} ${s.cells.length === 1 ? "frame" : "frames"}  ${sheetRange(s, precision)}  ~${s.tokens} tokens  ${displayPath(ctx, dir, s.path)}`);
      const totalTokens = sheets.reduce((sum, s) => sum + s.tokens, 0);
      const overBudget = totalTokens > tokenBudget;
      if (overBudget) ctx.log(`note: total tokens (${totalTokens}) exceeds vision.tokenBudget (${tokenBudget}); split the call or raise the budget.`);
      if (cappedFrames.skipped > 0) ctx.log(`note: ${cappedFrames.skipped} frame(s) omitted to stay within --max-tokens ${maxTokensOpt}; use a later time range to continue.`);
      return { data: { timeline, sheets, totalTokens, overBudget, warnings, manualEditVersion }, text };
    }

    // ── Individual-frame mode (original behaviour) ───────────────────────────
    const width = numberOption(parsed, "width", USAGE, { integer: true, min: 0 }) ?? (ctx.settings().get("frames.width") as number);
    const outDir = outArg === undefined ? {} : { outDir: path.resolve(ctx.cwd, outArg) };

    if (media !== undefined) {
      const dir = requireProject(ctx);
      const project = await readProject(dir);
      const { renderSourceFrames } = await import("../../compositor/frames.ts");
      const rendered = await renderSourceFrames(dir, project, media, times, { width, ...outDir });
      const duration = project.media[media]?.info?.duration ?? null;
      const lines = rendered.map((r) => `${formatTime(r.t)}  ${media}  ${displayPath(ctx, dir, r.path)}`);
      return { data: { media, duration, frames: rendered.map((r) => ({ t: r.t, path: r.path })) }, text: lines.join("\n") };
    }

    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const { renderFrames } = await import("../../compositor/frames.ts");
    const rendered = await renderFrames(dir, project, times, { width, ...outDir });
    const timeline = timelineDuration(project);
    const totalFrames = frameCount(timeline, project.output.fps);
    const frames = rendered.map((r) => {
      const { fps } = project.output;
      const frame = frameAt(r.t, fps);
      const clips = activeAtFrame(project, frame, fps).video.toReversed().map((rc) => ({
        id: rc.clip.id, track: rc.trackId, media: rc.mediaId, srcTime: Math.round(sourceTimeAtFrame(rc, frame, fps) * 1000) / 1000,
      }));
      return { t: r.t, frame, path: r.path, beyondEnd: frame >= totalFrames, clips };
    });
    const lines = frames.map((f) => `${formatTime(f.t)}  frame ${f.frame}  ${displayPath(ctx, dir, f.path)}`);
    const beyond = frames.filter((f) => f.beyondEnd).length;
    if (beyond > 0) lines.push(`warning: ${plural(beyond, "frame")} past the end of the timeline (${formatTime(timeline)}); ${beyond === 1 ? "it shows" : "they show"} only the background.`);
    return { data: { timeline, frames, warnings, manualEditVersion }, text: lines.join("\n") };
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

interface SheetFrameInput {
  t: number;
  image: { data: Buffer; width: number; height: number };
}

/** Caps frames list to stay under --max-tokens, returning how many were skipped. */
function capFrames(
  frames: SheetFrameInput[],
  maxTokens: number | undefined,
  columns: number,
  rows: number,
): { frames: SheetFrameInput[]; skipped: number } {
  if (maxTokens === undefined) return { frames, skipped: 0 };
  // Rough estimate: cut off after enough sheets to stay under the budget.
  // We don't know exact sheet sizes yet so we can only cap by frame count.
  // Limit to ceil(maxTokens / (approx tokens per sheet)) sheets.
  // At min (96px cell) each sheet is small; at max (960px) each is large.
  // Just trim to keep total frames below maxTokens / 1 token per frame (conservative).
  const framesPerSheet = columns * rows;
  // Estimate: how many sheets fit?
  // We don't have exact dims yet; use a placeholder of 1500 tokens/sheet (safe over-estimate).
  const maxSheets = Math.max(1, Math.floor(maxTokens / 1500));
  const maxFrames = maxSheets * framesPerSheet;
  if (frames.length <= maxFrames) return { frames, skipped: 0 };
  return { frames: frames.slice(0, maxFrames), skipped: frames.length - maxFrames };
}

/** Formats the time range for a sheet (first–last), rounded to `precision` decimals. */
function sheetRange(sheet: { cells: { t: number; label: string }[] }, precision: 1 | 2): string {
  const first = sheet.cells[0];
  const last = sheet.cells[sheet.cells.length - 1];
  if (!first || !last) return "";
  if (first === last) return sheetLabel(first.t, precision);
  return `${sheetLabel(first.t, precision)}\u2013${sheetLabel(last.t, precision)}`;
}

/** Maps sheets to text lines. */
function formatSheetLines<T>(sheets: T[], fn: (s: T, i: number) => string): string {
  return sheets.map((s, i) => fn(s, i)).join("\n");
}
