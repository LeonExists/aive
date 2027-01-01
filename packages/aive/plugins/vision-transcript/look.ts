/**
 * Pictures on demand: `aive vision zoom` (source frames at a higher rate over a range) and `aive vision verify`
 * (frames of the EDITED timeline, as the render will show them). Both make contact sheets for the vision subagent and
 * stay within the image-token budget. Zoom labels are SOURCE time, verify labels are TIMELINE time with clip ids.
 */
import path from "node:path";
import type { AiveSdk, CommandResult, PluginContext } from "../../src/core/plugin-api.ts";
import type { Project } from "../../src/core/types.ts";
import { clock2, findMedia, numberOption, openEdit, openProject, parse, plural, usageError } from "./common.ts";
import { readSettings } from "./indexer.ts";
import { clock, thousands } from "./timeline.ts";

// ---------------------------------------------------------------------------
// token budget

/** Layout constants of `renderContactSheets` needed to estimate a sheet before it exists. */
const GUTTER = 4;
const MAX_PIXELS = 1_150_000;
const MAX_SHEET_TOKENS = 1600;

/**
 * Upper estimate of the image tokens of one full sheet (`columns × rows` cells of `cellWidth`, pictures of `aspect` =
 * height / width), so the fps or the page size can be chosen before anything is decoded. Sheets never exceed it.
 */
export function estimateSheetTokens(columns: number, rows: number, cellWidth: number, aspect: number): number {
  const scale = Math.max(1, Math.min(3, Math.round(cellWidth / 160)));
  const titleH = 7 * scale + 2 * GUTTER + 4;
  const w = GUTTER + columns * (cellWidth + GUTTER);
  const h = titleH + GUTTER + rows * (Math.round(cellWidth * aspect) + GUTTER);
  return Math.min(MAX_SHEET_TOKENS, Math.ceil(Math.min(w * h, MAX_PIXELS) / 750));
}

/** What {@link planZoom} decided. */
export interface ZoomPlan {
  fps: number;
  frames: number;
  sheets: number;
  /** The fps was lowered to fit the budget. */
  lowered: boolean;
}

/** Number of frames of `fps` over `seconds` (at least one). */
const frameCount = (seconds: number, fps: number): number => Math.max(1, Math.ceil(seconds * fps - 1e-9));

/**
 * Chooses the sampling rate: the wanted `fps`, or the highest lower rate whose sheets fit `budget` tokens (at least one
 * sheet is always allowed).
 */
export function planZoom(seconds: number, fps: number, perSheet: number, tokensPerSheet: number, budget: number): ZoomPlan {
  const sheetsFor = (n: number): number => Math.ceil(n / perSheet);
  const n = frameCount(seconds, fps);
  if (sheetsFor(n) * tokensPerSheet <= budget) return { fps, frames: n, sheets: sheetsFor(n), lowered: false };
  const maxFrames = Math.max(1, Math.floor(budget / tokensPerSheet)) * perSheet;
  let lower = Math.max(0.01, Math.floor((maxFrames / seconds) * 100) / 100);
  while (lower > 0.01 && frameCount(seconds, lower) > maxFrames) lower = Math.max(0.01, Math.round((lower - 0.01) * 100) / 100);
  const frames = frameCount(seconds, lower);
  return { fps: lower, frames, sheets: sheetsFor(frames), lowered: true };
}

/** Frames per page: as many whole sheets as fit the budget (at least one). */
function pageSize(perSheet: number, tokensPerSheet: number, budget: number): number {
  return Math.max(1, Math.floor(budget / tokensPerSheet)) * perSheet;
}

/** fps as text: `4`, `1.6`. */
const fpsText = (fps: number): string => String(Math.round(fps * 100) / 100);

/** Picture shape (height / width) of something with a size, 16:9 when unknown. */
const aspectOf = (width: number | undefined, height: number | undefined): number => (width !== undefined && height !== undefined && width > 0 && height > 0 ? height / width : 9 / 16);

// ---------------------------------------------------------------------------
// aive vision zoom

const ZOOM_USAGE = "aive vision zoom <media> <a-b> [--fps N] [--max-tokens N]";

/** `aive vision zoom`: source frames of a range at a higher rate as contact sheets. */
export async function runZoom(args: string[], ctx: PluginContext, usage: string): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { fps: { type: "string" }, "max-tokens": { type: "string" } }, usage);
  if (positionals.length !== 2) throw usageError(a, `\`${ZOOM_USAGE}\` needs a media and a source time range.`, usage);
  const { dir, project } = await openProject(ctx);
  const id = findMedia(a, project, positionals[0]!);
  const ref = project.media[id]!;
  const info = ref.info;
  if (info === undefined) throw a.error("MEDIA_NOT_IMPORTED", `Media ${id} has no probe information.`, "Import the file with `aive import` first.");
  if (!info.hasVideo) throw a.error("NO_PICTURE", `${id} has no picture (audio only), so there is nothing to zoom into.`, `Its words: \`aive transcript ${id}\`.`);
  const s = readSettings(ctx);
  const wantFps = numberOption(a, "fps", values.fps, usage, { min: 1, max: 10 }) ?? Math.min(10, Math.max(1, Number(ctx.setting("vision.zoomFps") ?? 4) || 4));
  const budget = numberOption(a, "max-tokens", values["max-tokens"], usage, { min: 1, integer: true }) ?? s.tokenBudget;
  const [a0, b0] = a.timeline.parseRange(positionals[1]!);
  if (a0 >= info.duration) throw a.error("RANGE_OUTSIDE_MEDIA", `${clock(a0)} is past the end of ${id} (${clock(info.duration)}, source time).`, `Use a source range inside 0:00.0–${clock(info.duration)}.`, { media: id, duration: info.duration });
  const b1 = Math.min(b0, info.duration);
  const perSheet = s.columns * s.rows;
  const perSheetTokens = estimateSheetTokens(s.columns, s.rows, s.cellWidth, aspectOf(info.width, info.height));
  const plan = planZoom(b1 - a0, wantFps, perSheet, perSheetTokens, budget);
  const times = Array.from({ length: plan.frames }, (_, k) => Math.round((a0 + k / plan.fps) * 1000) / 1000).filter((t) => t < info.duration);
  const images = await a.frames.renderSourceImages(dir, project, id, times, { width: s.cellWidth, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) });
  const outDir = path.join(a.analysis.analysisDir(dir, id), "zoom");
  const name = path.basename(ref.path);
  const baseName = `zoom-${Math.round(a0 * 1000)}-${Math.round(b1 * 1000)}-f${fpsText(plan.fps).replace(".", "_")}`;
  const sheets = await a.frames.contactSheets(images.map((im) => ({ t: im.t, image: im.image })), {
    columns: s.columns,
    rows: s.rows,
    cellWidth: s.cellWidth,
    outDir,
    baseName,
    title: (cells) => `${id} (${name}) · source time ${cells[0]?.label ?? ""}–${cells[cells.length - 1]?.label ?? ""} · ${fpsText(plan.fps)} fps`,
  });
  const tokens = sheets.reduce((n, sh) => n + sh.tokens, 0);
  const note = plan.lowered ? `Lowered from ${fpsText(wantFps)} to ${fpsText(plan.fps)} fps so the sheets fit ${thousands(budget)} tokens; zoom into a shorter range for more detail.` : undefined;
  const oversize = tokens > budget ? `Even one sheet (~${thousands(tokens)} tokens) is over the ${thousands(budget)} token limit; raise --max-tokens or use a shorter range.` : undefined;
  const head = `${id} ${name} · zoom · source time ${clock2(a0)}–${clock2(b1)} · ${fpsText(plan.fps)} fps · ${plural(times.length, "frame")} · ${plural(sheets.length, "sheet")} (~${thousands(tokens)} tokens)`;
  const text = [
    head,
    ...(note === undefined ? [] : [note]),
    ...(oversize === undefined ? [] : [oversize]),
    ...sheets.map((sh, i) => `sheet ${i + 1}/${sheets.length}: ${sh.path}  (source ${sh.cells[0]!.label}–${sh.cells[sh.cells.length - 1]!.label}, ${plural(sh.cells.length, "frame")}, ~${thousands(sh.tokens)} tokens)`),
  ];
  return {
    data: {
      media: id,
      file: name,
      timeSpace: "source",
      range: [a0, b1],
      fps: plan.fps,
      requestedFps: wantFps,
      lowered: plan.lowered,
      tokens,
      tokenBudget: budget,
      sheets: sheets.map((sh) => ({ path: sh.path, t0: sh.cells[0]!.t, t1: sh.cells[sh.cells.length - 1]!.t, tokens: sh.tokens, width: sh.width, height: sh.height, cells: sh.cells })),
    },
    text: text.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// aive vision verify

/** A cut between two consecutive clips on the visible picture. */
export interface Cut {
  n: number;
  /** Timeline time of the first frame after the cut. */
  time: number;
  /** Output frame index of the first frame after the cut. */
  frame: number;
  before: string;
  after: string;
  /** True when the next clip continues the same media exactly where the previous one stopped (a split, not a jump). */
  seamless: boolean;
}

/**
 * Every place where the top visible layer changes from one clip to another (not into or out of a gap), in timeline
 * order (same-media splits last), plus the gaps in the picture. Frame-exact: the spans are the renderer's.
 */
export function findCuts(a: AiveSdk, project: Project): { cuts: Cut[]; gaps: [number, number][] } {
  const fps = project.output.fps;
  const spans = a.timeline.spans(project, fps);
  const cuts: Cut[] = [];
  const gaps: [number, number][] = [];
  spans.forEach((span, i) => {
    if (span.video.length === 0) {
      gaps.push([a.timeline.frameTime(span.first, fps), a.timeline.frameTime(span.end, fps)]);
      return;
    }
    const prev = spans[i - 1];
    const before = prev?.video.at(-1);
    const after = span.video.at(-1)!;
    if (before === undefined || before.clip.id === after.clip.id) return;
    const seamless = before.mediaId === after.mediaId && Math.abs(before.srcOut - after.srcIn) < 0.5 / fps;
    cuts.push({ n: cuts.length + 1, time: a.timeline.frameTime(span.first, fps), frame: span.first, before: before.clip.id, after: after.clip.id, seamless });
  });
  // Jumps first, splits of continuous footage (which only need a glance) last; numbered in that order.
  const ordered = [...cuts.filter((c) => !c.seamless), ...cuts.filter((c) => c.seamless)].map((c, i) => ({ ...c, n: i + 1 }));
  return { cuts: ordered, gaps };
}

const VERIFY_USAGE = "aive vision verify [<t1,t2,…> | <a-b>@<fps> | --cuts] [--page N] [--max-tokens N]";

/** Timeline frame with its clip label. */
interface Moment {
  t: number;
  clip: string;
  label: string;
  /** Cut number this cell belongs to (cuts mode). */
  cut?: number;
  /** What the cell shows relative to the cut. */
  role?: "minus" | "before" | "after" | "plus";
}

/** `aive vision verify`: frames of the edited timeline as contact sheets. */
export async function runVerify(args: string[], ctx: PluginContext, usage: string): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { cuts: { type: "boolean" }, page: { type: "string" }, "max-tokens": { type: "string" } }, usage);
  if (positionals.length > 1 || (positionals.length === 1 && values.cuts === true)) throw usageError(a, `\`${VERIFY_USAGE}\`: give times, a range@fps, or --cuts.`, usage);
  const { dir, project, version, manualEditVersion } = await openEdit(ctx, true);
  const s = readSettings(ctx);
  const budget = numberOption(a, "max-tokens", values["max-tokens"], usage, { min: 1, integer: true }) ?? s.tokenBudget;
  const page = numberOption(a, "page", values.page, usage, { min: 1, integer: true }) ?? 1;
  const fps = project.output.fps;
  const duration = a.timeline.timelineDuration(project);
  if (a.timeline.spans(project, fps).length === 0) throw a.error("EMPTY_TIMELINE", "The timeline is empty, so there is nothing to verify.", "Add clips first (`aive cut rough …`, `aive import`, …).");
  const topClip = (t: number): string => a.timeline.activeAtFrame(project, a.timeline.frameAt(t, fps), fps).video.at(-1)?.clip.id ?? "gap";
  const lastFrame = Math.max(0, a.timeline.frameCount(duration, fps) - 1);
  const frameT = (i: number): number => a.timeline.frameTime(Math.min(lastFrame, Math.max(0, i)), fps);
  const second = Math.max(1, Math.round(fps));
  const aspect = aspectOf(project.output.width, project.output.height);
  const outDir = path.join(a.paths.project(dir).dot, "vision", "_verify");

  let mode: "cuts" | "times";
  let rows: Moment[][] = []; // cuts: one row of 4 per cut; times: one moment per row
  let cuts: Cut[] = [];
  let gaps: [number, number][] = [];
  let columns: number;
  let rowsPerSheet: number;
  const spec = positionals[0];
  if (spec === undefined) {
    mode = "cuts";
    ({ cuts, gaps } = findCuts(a, project));
    if (cuts.length === 0) {
      const text = `timeline v${version} · ${clock2(duration)} · timeline time: no cuts between clips on the picture${gaps.length > 0 ? `, ${plural(gaps.length, "gap")}: ${gaps.map((g) => `${clock2(g[0])}–${clock2(g[1])}`).join(", ")}` : ""}. Look at moments with \`aive vision verify <t1,t2,…>\`.`;
      return { data: { version, manualEditVersion, timeSpace: "timeline", mode, cuts: [], gaps, sheets: [], page: 1, pages: 1 }, text: manualEditVersion === null ? text : `note: unsaved manual edits in the project file were saved as v${manualEditVersion} first.\n${text}` };
    }
    columns = 4;
    rowsPerSheet = s.rows;
    rows = cuts.map((c) => {
      const cell = (i: number, role: NonNullable<Moment["role"]>): Moment => {
        const t = frameT(i);
        const clip = topClip(t);
        return { t, clip, cut: c.n, role, label: role === "before" ? `${clock2(t)} ${clip}|` : role === "after" ? `|${clip} ${clock2(t)}` : `${clock2(t)} ${clip}` };
      };
      return [cell(c.frame - second, "minus"), cell(c.frame - 1, "before"), cell(c.frame, "after"), cell(c.frame + second, "plus")];
    });
  } else {
    mode = "times";
    columns = s.columns;
    rowsPerSheet = s.rows;
    let times: number[];
    if (spec.includes("@")) {
      const [r, rate] = spec.split("@") as [string, string];
      const [t0, t1] = a.timeline.parseRange(r);
      const n = Number(rate);
      if (!(n > 0) || !Number.isFinite(n)) throw usageError(a, `"${rate}" is not a sampling rate (frames per second).`, usage);
      times = [];
      for (let k = 0; t0 + k / n < t1 - 1e-9; k++) times.push(Math.round((t0 + k / n) * 1000) / 1000);
      if (times.length > 2000) throw a.error("TOO_MANY_FRAMES", `${spec} is ${times.length} frames; the limit is 2000 per call.`, "Lower the rate or shorten the range.");
    } else {
      times = spec.split(",").map((x) => a.timeline.parseTime(x));
    }
    if (times.length === 0) throw usageError(a, `"${spec}" gives no times.`, usage);
    rows = times.map((t) => {
      const snapped = a.timeline.frameTime(a.timeline.frameAt(t, fps), fps);
      const clip = topClip(snapped);
      return [{ t: snapped, clip, label: `${clock2(snapped)} ${clip}` }];
    });
  }

  const perSheetRows = rowsPerSheet * (mode === "cuts" ? 1 : columns);
  const tokensPerSheet = estimateSheetTokens(columns, rowsPerSheet, s.cellWidth, aspect);
  const perPage = pageSize(perSheetRows, tokensPerSheet, budget);
  const pages = Math.ceil(rows.length / perPage);
  if (page > pages) throw a.error("PAGE_OUT_OF_RANGE", `There ${pages === 1 ? "is 1 page" : `are ${pages} pages`} (page ${page} was asked for).`, `Use --page 1${pages > 1 ? `-${pages}` : ""}.`, { page, pages });
  const first = (page - 1) * perPage;
  const slice = rows.slice(first, first + perPage);
  const moments = slice.flat();
  const images = await a.frames.renderTimelineImages(dir, project, moments.map((m) => m.t), { width: s.cellWidth, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) });
  let sheetNo = 0;
  const sheets = await a.frames.contactSheets(moments.map((m, i) => ({ t: m.t, label: m.label, image: images[i]!.image })), {
    columns,
    rows: rowsPerSheet,
    cellWidth: s.cellWidth,
    outDir,
    baseName: `${mode}-p${page}`,
    title: (cells) => {
      const k = sheetNo++;
      if (mode === "cuts") {
        const lo = first + k * rowsPerSheet + 1;
        return `timeline v${version} · cuts ${lo}–${Math.min(lo + rowsPerSheet - 1, first + slice.length)} of ${cuts.length}`;
      }
      return `timeline v${version} · ${clock2(cells[0]!.t)}–${clock2(cells[cells.length - 1]!.t)}`;
    },
  });
  const tokens = sheets.reduce((n, sh) => n + sh.tokens, 0);
  // Cells of each sheet with the clip they show.
  let cursor = 0;
  const sheetData = sheets.map((sh) => {
    const cells = sh.cells.map((c) => {
      const m = moments[cursor++]!;
      return { t: c.t, label: c.label, clip: m.clip, ...(m.cut === undefined ? {} : { cut: m.cut, role: m.role }) };
    });
    return { path: sh.path, tokens: sh.tokens, width: sh.width, height: sh.height, cells };
  });
  const text: string[] = [`timeline v${version} · ${clock2(duration)} · timeline time · ${mode === "cuts" ? plural(cuts.length, "cut") : plural(rows.length, "frame")} · page ${page} of ${pages} · ${plural(sheets.length, "sheet")} (~${thousands(tokens)} tokens)`];
  if (manualEditVersion !== null) text.push(`note: unsaved manual edits in the project file were saved as v${manualEditVersion} first.`);
  if (mode === "cuts") {
    text.push("Each row: [1 s before the cut, last frame before, first frame after, 1 s after]; labels are timeline time and clip id.");
    slice.forEach((_, i) => {
      const c = cuts[first + i]!;
      text.push(`cut ${c.n}: ${c.before} → ${c.after} at ${clock2(c.time)}${c.seamless ? " (same media, source continues: a split, not a jump)" : ""}`);
    });
    if (gaps.length > 0) text.push(`note: ${plural(gaps.length, "gap")} in the picture (black): ${gaps.map((g) => `${clock2(g[0])}–${clock2(g[1])}`).join(", ")}`);
  } else {
    const beyond = moments.filter((m) => m.clip === "gap");
    if (beyond.length > 0) text.push(`note: ${plural(beyond.length, "frame")} show no clip (past the end or in a gap): only the background.`);
  }
  sheetData.forEach((sh, i) => text.push(`sheet ${i + 1}/${sheetData.length}: ${sh.path}  (~${thousands(sh.tokens)} tokens)`));
  if (page < pages) text.push(`More: ${plural(pages - page, "page")} left, e.g. \`aive vision verify ${spec ?? "--cuts"} --page ${page + 1}\``);
  return {
    data: {
      version,
      manualEditVersion,
      timeSpace: "timeline",
      duration,
      mode,
      page,
      pages,
      ...(mode === "cuts" ? { cuts: slice.map((_, i) => cuts[first + i]), totalCuts: cuts.length, gaps } : { frames: slice.length }),
      tokens,
      tokenBudget: budget,
      sheets: sheetData,
    },
    text: text.join("\n"),
  };
}
