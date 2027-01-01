/**
 * Timestamped contact sheets: frames packed into grids, each cell labelled with its time, so
 * Claude can look at many moments for few image tokens (SPEC §3.5).
 *
 * CONTRACT (orchestrator) — implemented in task P2-T3.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../core/fsutil.ts";
import { formatTime } from "../core/timeline.ts";
import type { ContactSheet, Seconds } from "../core/types.ts";
import { drawText } from "./font.ts";
import { downscale, encodePngAsync } from "./png.ts";

/** One frame to place on a sheet (RGBA, any size; it is fitted into the cell). */
export interface SheetFrame {
  t: Seconds;
  /** Cell label; default the formatted time, e.g. "1:02:03.4". */
  label?: string;
  image: { data: Buffer; width: number; height: number };
}

/** Layout of the sheets. */
export interface SheetOptions {
  columns: number;
  rows: number;
  /** Width of one cell's picture in pixels; height follows the frames' aspect. */
  cellWidth: number;
  /** Folder for the PNGs (created). */
  outDir: string;
  /** File name stem: `<baseName>-001.png`, `-002.png`, … */
  baseName: string;
  /**
   * Optional header drawn above the grid. Either a fixed string or a function called
   * per sheet with the cells on that page — use a function for per-page time ranges.
   */
  title?: string | ((cells: { t: Seconds; label: string }[]) => string);
}

/* -------------------------------------------------------------------------- */
/* Label helpers (exported for CLI re-use)                                     */
/* -------------------------------------------------------------------------- */

/**
 * Decides the label precision for a set of times:
 * 2 decimal places when any time has a non-zero 2nd decimal after rounding,
 * else 1 decimal place.
 */
export function sheetLabelPrecision(times: readonly number[]): 1 | 2 {
  for (const t of times) {
    const rounded100 = Math.round(Math.abs(t) * 100);
    if (rounded100 % 10 !== 0) return 2;
  }
  return 1;
}

/**
 * Formats `t` as a time label rounded to `precision` decimal places.
 * `precision = 1` gives "1:02:03.5"; `precision = 2` gives "1:02:03.46".
 */
export function sheetLabel(t: number, precision: 1 | 2 = 1): string {
  const scale = precision === 1 ? 10 : 100;
  const rounded = Math.round(t * scale) / scale;
  const full = formatTime(rounded); // "m:ss.mmm" or "h:mm:ss.mmm"
  // Trim to `precision` decimal digits
  return full.replace(/\.(\d+)$/, (_, frac: string) => "." + frac.slice(0, precision));
}

/* -------------------------------------------------------------------------- */
/* Internal helpers                                                             */
/* -------------------------------------------------------------------------- */

/** Dark grey background colour [R, G, B]. */
const BG: [number, number, number] = [30, 30, 30];

/** Gutter between cells and sheet edges, in pixels. */
const GUTTER = 4;

/** Font height in raw pixels (at scale 1). */
const FONT_H = 7;

/** Maximum PNG long-edge in pixels (Claude API rescales beyond this). */
const MAX_LONG_EDGE = 1568;

/** Maximum PNG pixel count (≈1.15 MP; Claude API rescales beyond this). */
const MAX_PIXELS = 1_150_000;

/** Maximum token count per sheet (capped by API rescaling threshold). */
const MAX_TOKENS = 1600;

/** Font scale for a given cell width: `clamp(round(w/160), 1, 3)`. */
function labelScale(cellWidth: number): number {
  return Math.max(1, Math.min(3, Math.round(cellWidth / 160)));
}

/** Fill a rectangle `[x0, y0, x1, y1)` in an RGBA buffer with a solid opaque colour. */
function fillRect(
  rgba: Buffer,
  bufW: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
): void {
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const i = (py * bufW + px) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
}

/** Copy a downscaled frame into the destination buffer at (dstX, dstY), clipping. */
function blitOpaque(
  dst: Buffer,
  dstW: number,
  dstH: number,
  src: Buffer,
  srcW: number,
  srcH: number,
  dstX: number,
  dstY: number,
): void {
  for (let sy = 0; sy < srcH; sy++) {
    const dy = dstY + sy;
    if (dy < 0 || dy >= dstH) continue;
    for (let sx = 0; sx < srcW; sx++) {
      const dx = dstX + sx;
      if (dx < 0 || dx >= dstW) continue;
      const si = (sy * srcW + sx) * 4;
      const di = (dy * dstW + dx) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = 255;
    }
  }
}

/**
 * Finds the largest integer cellWidth ≤ `requested` such that the resulting
 * sheet stays within `MAX_LONG_EDGE` on the long edge and `MAX_PIXELS` total.
 * Uses exact arithmetic for the long-edge constraint (avoids floor/rounding overshoot).
 * `aspectRatio` = cellHeight / cellWidth; `titleH` is the title bar height in pixels.
 */
function fitCellWidth(
  requested: number,
  columns: number,
  rows: number,
  aspectRatio: number,
  titleH: number,
): { cellWidth: number; cellHeight: number } {
  // Exact maximum cellWidth so that sheetW = GUTTER*(cols+1) + cols*cw ≤ MAX_LONG_EDGE
  const maxCwByWidth = Math.floor((MAX_LONG_EDGE - GUTTER * (columns + 1)) / columns);

  // Exact maximum cellWidth so that sheetH = titleH + GUTTER*(rows+1) + rows*ch ≤ MAX_LONG_EDGE
  // where ch = round(cw * aspectRatio) ≈ cw * aspectRatio
  const headroom = MAX_LONG_EDGE - titleH - GUTTER * (rows + 1);
  const maxCwByHeight = headroom > 0 && aspectRatio > 0
    ? Math.floor(headroom / (rows * aspectRatio))
    : 0;

  let cw = Math.min(Math.max(1, Math.round(requested)), maxCwByWidth, maxCwByHeight);

  // Satisfy pixel constraint with at most a few iterations (quadratic convergence)
  for (let iter = 0; iter < 4; iter++) {
    const ch = Math.max(1, Math.round(cw * aspectRatio));
    const w = GUTTER + columns * (cw + GUTTER);
    const h = titleH + GUTTER + rows * (ch + GUTTER);
    if (w * h <= MAX_PIXELS) break;
    const sf = Math.sqrt(MAX_PIXELS / (w * h));
    const next = Math.max(1, Math.floor(cw * sf));
    if (next >= cw) { cw = Math.max(1, cw - 1); break; } // stuck — nudge down
    cw = next;
  }

  return { cellWidth: cw, cellHeight: Math.max(1, Math.round(cw * aspectRatio)) };
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Packs `frames` (in the given order) into as many PNG contact sheets as needed.
 *
 * - Grid is `columns × rows` cells; as many sheets as required (named `<baseName>-001.png` …).
 * - Each cell: the frame is fitted with "contain" (aspect preserved) via area-average downscale
 *   into a `cellWidth × cellHeight` box; `cellHeight` is derived from the first frame's aspect.
 * - Label drawn in a dark semi-transparent box at the cell's top-left (white text, `sheetLabel`
 *   rounded to 1 or 2 decimal places based on the precision needed). Font scale is
 *   `clamp(round(cellWidth/160), 1, 3)`.
 * - Dark grey background, 4 px gutters.
 * - Cell width is reduced automatically if the sheet would exceed 1568 px on the long edge
 *   or 1.15 MP (Claude API rescaling threshold).
 * - The last sheet is trimmed to the rows actually used.
 * - Optional title bar: `title` string or function `(cells) => string` (called per page).
 * - Returns {@link ContactSheet} entries with `path`, `width`, `height`, `cells` and
 *   `tokens = min(ceil(width × height / 750), 1600)`.
 * - PNG bytes are deterministic (same pixels always → same bytes via zlib level 6).
 */
export async function renderContactSheets(frames: SheetFrame[], opts: SheetOptions): Promise<ContactSheet[]> {
  if (frames.length === 0) return [];

  const { columns, rows, outDir, baseName } = opts;
  const framesPerSheet = columns * rows;
  const nSheets = Math.ceil(frames.length / framesPerSheet);

  // cellHeight from first frame's aspect (fallback to square if image is 0-size)
  const firstImg = frames[0]!.image;
  const aspectRatio = firstImg.width > 0 ? firstImg.height / firstImg.width : 1;

  // Compute the label precision from all frame times
  const allTimes = frames.map((f) => f.t);
  const precision = sheetLabelPrecision(allTimes);

  // Initial scale-dependent values (may be reduced by fitCellWidth)
  const scale = labelScale(opts.cellWidth);
  const hasTitleBar = opts.title !== undefined;
  const approxTitleH = hasTitleBar ? FONT_H * scale + 2 * GUTTER + 4 : 0;

  // Find the effective cell width that fits within size limits
  const { cellWidth, cellHeight } = fitCellWidth(opts.cellWidth, columns, rows, aspectRatio, approxTitleH);
  const effectiveScale = labelScale(cellWidth);

  // Final title bar height
  const titleH = hasTitleBar ? FONT_H * effectiveScale + 2 * GUTTER + 4 : 0;

  // Full sheet dimensions (for all sheets except possibly the last)
  const sheetW = GUTTER + columns * (cellWidth + GUTTER);
  const sheetH = titleH + GUTTER + rows * (cellHeight + GUTTER);

  await mkdir(outDir, { recursive: true });

  const sheets: ContactSheet[] = [];

  for (let p = 0; p < nSheets; p++) {
    // Build the cells list for this page first (needed for title function + label precision)
    const pageStart = p * framesPerSheet;
    const pageCount = Math.min(framesPerSheet, frames.length - pageStart);
    const usedRows = Math.ceil(pageCount / columns);

    // Trim height for the last sheet if it has fewer rows
    const pageH = p === nSheets - 1
      ? titleH + GUTTER + usedRows * (cellHeight + GUTTER)
      : sheetH;

    // Allocate buffer and fill with background
    const buf = Buffer.allocUnsafe(sheetW * pageH * 4);
    fillRect(buf, sheetW, 0, 0, sheetW, pageH, BG[0], BG[1], BG[2]);

    const cells: { t: Seconds; label: string }[] = [];

    // Draw cells (needed before title so we have cell labels for the title function)
    for (let ci = 0; ci < pageCount; ci++) {
      const frame = frames[pageStart + ci]!;

      const col = ci % columns;
      const row = Math.floor(ci / columns);
      const cellX = GUTTER + col * (cellWidth + GUTTER);
      const cellY = titleH + GUTTER + row * (cellHeight + GUTTER);

      // Fit the frame into the cell box (contain; only downscale, never upscale)
      const { data: imgData, width: imgW, height: imgH } = frame.image;
      const sf = imgW > 0 && imgH > 0 ? Math.min(cellWidth / imgW, cellHeight / imgH) : 1;
      const fittedW = sf < 1 ? Math.max(1, Math.round(imgW * sf)) : imgW;
      const { data: scaled, width: scaledW, height: scaledH } = downscale(imgData, imgW, imgH, fittedW);

      // Centre in the cell
      const offX = Math.floor((cellWidth - scaledW) / 2);
      const offY = Math.floor((cellHeight - scaledH) / 2);

      blitOpaque(buf, sheetW, pageH, scaled, scaledW, scaledH, cellX + offX, cellY + offY);

      // Label
      const rawLabel = frame.label ?? sheetLabel(frame.t, precision);
      const labelPad = Math.max(2, effectiveScale);
      drawText(buf, sheetW, pageH, cellX + labelPad, cellY + labelPad, rawLabel, {
        scale: effectiveScale,
        color: [255, 255, 255],
        background: [0, 0, 0, 160],
        padding: labelPad,
      });

      cells.push({ t: frame.t, label: rawLabel });
    }

    // Draw title bar (above cells; drawn after cells since function needs cells)
    if (opts.title !== undefined) {
      const titleText = typeof opts.title === "function" ? opts.title(cells) : opts.title;
      fillRect(buf, sheetW, 0, 0, sheetW, titleH, 50, 50, 50);
      drawText(buf, sheetW, pageH, GUTTER, GUTTER + 2, titleText, {
        scale: effectiveScale,
        color: [220, 220, 220],
      });
    }

    // Encode and write
    const num = String(p + 1).padStart(3, "0");
    const filePath = path.join(outDir, `${baseName}-${num}.png`);
    await writeFileAtomic(filePath, await encodePngAsync(buf, sheetW, pageH));

    sheets.push({
      path: path.resolve(filePath),
      width: sheetW,
      height: pageH,
      cells,
      tokens: Math.min(Math.ceil((sheetW * pageH) / 750), MAX_TOKENS),
    });
  }

  return sheets;
}
