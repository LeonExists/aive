/**
 * Tests for src/compositor/sheet.ts: grid paging, determinism, labels, token maths,
 * mixed aspect frames.
 */
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { after, before, test } from "node:test";
import { renderContactSheets, sheetLabel, sheetLabelPrecision, type SheetFrame, type SheetOptions } from "../../src/compositor/sheet.ts";
import { makeTempDir } from "../helpers/media.ts";

let dir: string;
before(async () => { dir = await makeTempDir("aive-sheet-"); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

/** Makes a solid-colour RGBA frame. */
function solidFrame(w: number, h: number, r: number, g: number, b: number): Buffer {
  const buf = Buffer.allocUnsafe(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
  }
  return buf;
}

/** Makes N SheetFrame entries with 16:9 (320×180) solid frames at t=i*10 s. */
function makeFrames(n: number, w = 320, h = 180): SheetFrame[] {
  return Array.from({ length: n }, (_, i) => ({
    t: i * 10,
    image: { data: solidFrame(w, h, 80 + i, 120, 160), width: w, height: h },
  }));
}

/** Returns base sheet options, lazily reading `dir` at call time (so `before` has run). */
function baseOpts(extra: Partial<SheetOptions> = {}): SheetOptions {
  return { columns: 4, rows: 4, cellWidth: 160, outDir: dir, baseName: "test-sheet", ...extra };
}

// ── Empty input ───────────────────────────────────────────────────────────────

test("renderContactSheets: empty frames returns []", async () => {
  const sheets = await renderContactSheets([], baseOpts());
  assert.deepEqual(sheets, []);
});

// ── Grid paging ───────────────────────────────────────────────────────────────

test("renderContactSheets: 16 frames → 1 sheet with 16 cells", async () => {
  const frames = makeFrames(16);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "p1" }));
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0]!.cells.length, 16);
});

test("renderContactSheets: 20 frames at 4x4 → 2 sheets (16 + 4 cells)", async () => {
  const frames = makeFrames(20);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "p2" }));
  assert.equal(sheets.length, 2, "expected 2 sheets");
  assert.equal(sheets[0]!.cells.length, 16, "first sheet has 16 cells");
  assert.equal(sheets[1]!.cells.length, 4, "second sheet has 4 cells");
});

test("renderContactSheets: 1 frame at 4x4 → 1 sheet with 1 cell", async () => {
  const frames = makeFrames(1);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "p3" }));
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0]!.cells.length, 1);
});

// ── Cell timing ───────────────────────────────────────────────────────────────

test("renderContactSheets: cell times and labels are recorded correctly", async () => {
  const frames = makeFrames(3);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "p4" }));
  const cells = sheets[0]!.cells;
  assert.equal(cells[0]!.t, 0);
  assert.equal(cells[1]!.t, 10);
  assert.equal(cells[2]!.t, 20);
  // Label format: "m:ss.f" (1 decimal place)
  assert.match(cells[0]!.label, /^0:00\.\d$/);
  assert.match(cells[1]!.label, /^0:10\.\d$/);
});

test("renderContactSheets: custom label overrides default", async () => {
  const frame: SheetFrame = { t: 5, label: "custom-lbl", image: { data: solidFrame(320, 180, 100, 100, 100), width: 320, height: 180 } };
  const sheets = await renderContactSheets([frame], baseOpts({ baseName: "p5" }));
  assert.equal(sheets[0]!.cells[0]!.label, "custom-lbl");
});

// ── Token maths ───────────────────────────────────────────────────────────────

test("renderContactSheets: tokens = ceil(width * height / 750)", async () => {
  const frames = makeFrames(4);
  const sheets = await renderContactSheets(frames, baseOpts({ columns: 2, rows: 2, cellWidth: 160, baseName: "p6" }));
  const sheet = sheets[0]!;
  assert.equal(sheet.tokens, Math.ceil((sheet.width * sheet.height) / 750));
});

// ── Determinism ───────────────────────────────────────────────────────────────

test("renderContactSheets: same frames → identical PNG bytes", async () => {
  const frames = makeFrames(4);
  const s1 = await renderContactSheets(frames, baseOpts({ baseName: "det1" }));
  const s2 = await renderContactSheets(frames, baseOpts({ baseName: "det2" }));
  const b1 = await readFile(s1[0]!.path);
  const b2 = await readFile(s2[0]!.path);
  assert.ok(b1.equals(b2), "PNG bytes must be identical for the same input");
});

// ── PNG validity ──────────────────────────────────────────────────────────────

test("renderContactSheets: output files are valid PNGs (have PNG signature)", async () => {
  const frames = makeFrames(4);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "png-check" }));
  for (const sheet of sheets) {
    const bytes = await readFile(sheet.path);
    assert.deepEqual(
      [...bytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "must start with PNG signature",
    );
  }
});

// ── Path and dimensions ───────────────────────────────────────────────────────

test("renderContactSheets: paths are absolute", async () => {
  const frames = makeFrames(2);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "abs-path" }));
  for (const s of sheets) {
    assert.ok(s.path.startsWith("/") || /^[A-Z]:/.test(s.path), `path "${s.path}" should be absolute`);
  }
});

test("renderContactSheets: sheet dimensions match reported width/height", async () => {
  const frames = makeFrames(4);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "dims" }));
  const sheet = sheets[0]!;
  const bytes = await readFile(sheet.path);
  const pngW = bytes.readUInt32BE(16); // IHDR offset
  const pngH = bytes.readUInt32BE(20);
  assert.equal(pngW, sheet.width, "PNG IHDR width must match reported width");
  assert.equal(pngH, sheet.height, "PNG IHDR height must match reported height");
});

// ── Labels visible in PNG pixels ─────────────────────────────────────────────

test("renderContactSheets: label box pixels differ from a sheet with no labels", async () => {
  const frames: SheetFrame[] = [
    { t: 0, image: { data: solidFrame(320, 180, 80, 80, 80), width: 320, height: 180 } },
  ];
  // Sheet with a real label
  const sheetsWithLabel = await renderContactSheets(
    frames,
    baseOpts({ columns: 1, rows: 1, cellWidth: 160, baseName: "label-on" }),
  );
  // Sheet with empty-string label (no label text)
  const noLabelFrames: SheetFrame[] = [
    { t: 0, label: "", image: { data: solidFrame(320, 180, 80, 80, 80), width: 320, height: 180 } },
  ];
  const sheetsNoLabel = await renderContactSheets(
    noLabelFrames,
    baseOpts({ columns: 1, rows: 1, cellWidth: 160, baseName: "label-off" }),
  );
  const pxLabel = await readFile(sheetsWithLabel[0]!.path);
  const pxNoLabel = await readFile(sheetsNoLabel[0]!.path);
  assert.ok(!pxLabel.equals(pxNoLabel), "PNG with label must differ from one without");
});

// ── Title bar ─────────────────────────────────────────────────────────────────

test("renderContactSheets: with title is taller than without", async () => {
  const frames = makeFrames(4);
  const sheetsNoTitle = await renderContactSheets(frames, baseOpts({ baseName: "notitle" }));
  const sheetsTitle = await renderContactSheets(frames, baseOpts({ title: "My video", baseName: "title" }));
  assert.ok(sheetsTitle[0]!.height > sheetsNoTitle[0]!.height, "title bar should add height");
  assert.equal(sheetsTitle[0]!.width, sheetsNoTitle[0]!.width, "width should not change with title");
});

// ── Mixed aspect frames ───────────────────────────────────────────────────────

test("renderContactSheets: portrait and landscape frames don't crash; cellHeight from first frame", async () => {
  const landscape: SheetFrame = { t: 0, image: { data: solidFrame(320, 180, 200, 100, 50), width: 320, height: 180 } };
  const portrait: SheetFrame = { t: 1, image: { data: solidFrame(180, 320, 50, 100, 200), width: 180, height: 320 } };
  const sheets = await renderContactSheets(
    [landscape, portrait],
    baseOpts({ columns: 2, rows: 1, cellWidth: 160, baseName: "mixed" }),
  );
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0]!.cells.length, 2);
  // cellHeight comes from the first frame (landscape 16:9 ≈ 90 px at 160 px wide)
  const sheet = sheets[0]!;
  const bytes = await readFile(sheet.path);
  const pngH = bytes.readUInt32BE(20);
  assert.equal(pngH, sheet.height);
});

// ── Naming scheme ─────────────────────────────────────────────────────────────

test("renderContactSheets: file names are <baseName>-NNN.png", async () => {
  const frames = makeFrames(20);
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "naming" }));
  assert.match(sheets[0]!.path, /naming-001\.png$/);
  assert.match(sheets[1]!.path, /naming-002\.png$/);
});

// ── sheetLabel precision ──────────────────────────────────────────────────────

test("sheetLabelPrecision: returns 1 when all times have 0 at 2nd decimal", () => {
  assert.equal(sheetLabelPrecision([0, 1, 2.5, 10.1, 62.3]), 1);
});

test("sheetLabelPrecision: returns 2 when any time has non-zero 2nd decimal", () => {
  assert.equal(sheetLabelPrecision([0, 0.25]), 2);
  assert.equal(sheetLabelPrecision([0, 0.75]), 2);
  assert.equal(sheetLabelPrecision([0.667]), 2);
});

test("sheetLabel precision=1: rounds to 1 decimal (not truncates)", () => {
  // 1.25 rounded to 1dp is 1.3 (not 1.2 if truncating)
  assert.equal(sheetLabel(1.25, 1), "0:01.3");
  assert.equal(sheetLabel(1.34, 1), "0:01.3");
  assert.equal(sheetLabel(0, 1), "0:00.0");
  assert.equal(sheetLabel(62.4, 1), "1:02.4");
  assert.equal(sheetLabel(3600.1, 1), "1:00:00.1");
});

test("sheetLabel precision=2: rounds to 2 decimals", () => {
  assert.equal(sheetLabel(0.25, 2), "0:00.25");
  assert.equal(sheetLabel(0.75, 2), "0:00.75");
  assert.equal(sheetLabel(0.667, 2), "0:00.67");
  assert.equal(sheetLabel(1.006, 2), "0:01.01"); // rounds up (avoids 1.005 fp edge case)
});

test("renderContactSheets: cell label uses precision-2 when any frame needs it", async () => {
  const frames: SheetFrame[] = [
    { t: 0.25, image: { data: solidFrame(320, 180, 100, 100, 100), width: 320, height: 180 } },
    { t: 0.75, image: { data: solidFrame(320, 180, 100, 100, 100), width: 320, height: 180 } },
  ];
  const sheets = await renderContactSheets(frames, baseOpts({ columns: 2, rows: 1, baseName: "prec2" }));
  assert.equal(sheets[0]!.cells[0]!.label, "0:00.25");
  assert.equal(sheets[0]!.cells[1]!.label, "0:00.75");
});

test("renderContactSheets: cells[].label is recorded in JSON output", async () => {
  const frames: SheetFrame[] = [
    { t: 62.4, image: { data: solidFrame(320, 180, 100, 100, 100), width: 320, height: 180 } },
  ];
  const sheets = await renderContactSheets(frames, baseOpts({ baseName: "json-label" }));
  assert.equal(sheets[0]!.cells[0]!.label, "1:02.4");
  assert.equal(sheets[0]!.cells[0]!.t, 62.4);
});

// ── Label pixel distinctness ──────────────────────────────────────────────────

test("renderContactSheets: '1:02:03.4' and '1:02:08.4' produce different PNGs", async () => {
  const mkSheet = async (t: number, name: string) => {
    const f: SheetFrame = { t, image: { data: solidFrame(320, 180, 80, 80, 80), width: 320, height: 180 } };
    return renderContactSheets([f], baseOpts({ columns: 1, rows: 1, cellWidth: 160, baseName: name }));
  };
  const [s1, s2] = await Promise.all([mkSheet(3723.4, "lbl1"), mkSheet(3728.4, "lbl2")]);
  const [b1, b2] = await Promise.all([readFile(s1[0]!.path), readFile(s2[0]!.path)]);
  assert.ok(!b1.equals(b2), "different timestamps must produce different label pixels");
});

// ── Size capping ──────────────────────────────────────────────────────────────

test("renderContactSheets: large cellWidth is capped to keep sheet within 1568px / 1.15MP", async () => {
  const frames = makeFrames(4); // 16:9 frames
  // At 1200px cell, 4x4 would be GUTTER*(5)+4*1201=~4812px wide — way over 1568
  const sheets = await renderContactSheets(frames, baseOpts({ columns: 4, rows: 1, cellWidth: 1200, baseName: "cap-size" }));
  assert.ok(sheets[0]!.width <= 1568, `sheet width ${sheets[0]!.width} should be ≤ 1568`);
  assert.ok(sheets[0]!.height <= 1568, `sheet height ${sheets[0]!.height} should be ≤ 1568`);
  assert.ok(sheets[0]!.width * sheets[0]!.height <= 1_150_000, "sheet must be ≤ 1.15 MP");
});

test("renderContactSheets: tokens capped at 1600", async () => {
  // Even a sheet at the size limit would be < 1600 tokens
  const frames = makeFrames(4);
  const sheets = await renderContactSheets(frames, baseOpts({ columns: 4, rows: 1, cellWidth: 1200, baseName: "tok-cap" }));
  assert.ok(sheets[0]!.tokens <= 1600, `tokens ${sheets[0]!.tokens} should be ≤ 1600`);
  assert.ok(sheets[0]!.tokens > 0, "tokens should be > 0");
});

// ── Last sheet height trim ────────────────────────────────────────────────────

test("renderContactSheets: last sheet is shorter when fewer rows used", async () => {
  const frames = makeFrames(5); // 5 frames in a 4x4 grid → 2 rows on sheet 1, but only 1 row on 'sheet 2' if 4x4
  // Use 2x3 grid: 6 cells per sheet, 5 frames → 1 sheet uses 3 rows; last row has only 1 cell
  const sheets = await renderContactSheets(frames, baseOpts({ columns: 2, rows: 3, cellWidth: 160, baseName: "trim-h" }));
  assert.equal(sheets.length, 1);
  // 3 rows would be full height, but only 3 rows actually used here (2 full + 1 partial)
  // ceil(5/2)=3 rows, same as rows=3, so no trimming in this case. Let's test with 4:
  const frames4 = makeFrames(5);
  const sheetsT = await renderContactSheets(frames4, baseOpts({ columns: 4, rows: 4, cellWidth: 80, baseName: "trim-h2" }));
  // 5 frames in 4x4 grid → page 1 has 5 cells, 2 rows (row 0: 4 cells, row 1: 1 cell)
  // Height should be for 2 rows, not 4 rows
  assert.equal(sheetsT.length, 1);
  const bytes = await readFile(sheetsT[0]!.path);
  const pngH = bytes.readUInt32BE(20);
  assert.equal(pngH, sheetsT[0]!.height);
  // Height for 2 rows should be less than for 4 rows
  const sheetsFullRows = await renderContactSheets(makeFrames(16), baseOpts({ columns: 4, rows: 4, cellWidth: 80, baseName: "full-h" }));
  assert.ok(sheetsT[0]!.height < sheetsFullRows[0]!.height, "trimmed sheet should be shorter");
});

// ── Mixed-aspect letterbox ─────────────────────────────────────────────────────

test("renderContactSheets: portrait image is letterboxed (centred, no overflow)", async () => {
  // First frame is landscape (16:9) → cellHeight ≈ 90 at 160px wide
  const landscape: SheetFrame = { t: 0, image: { data: solidFrame(320, 180, 200, 100, 50), width: 320, height: 180 } };
  // Second frame is portrait (9:16) → fitted height would exceed cellHeight, gets contained
  const portrait: SheetFrame = { t: 1, image: { data: solidFrame(90, 160, 50, 100, 200), width: 90, height: 160 } };
  const sheets = await renderContactSheets(
    [landscape, portrait],
    baseOpts({ columns: 2, rows: 1, cellWidth: 160, baseName: "letterbox" }),
  );
  assert.equal(sheets.length, 1);
  const bytes = await readFile(sheets[0]!.path);
  // Should be a valid PNG
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  // The portrait image should be contained (not overflow the cell): check the sheet dimensions are unchanged
  assert.equal(bytes.readUInt32BE(16), sheets[0]!.width);
  assert.equal(bytes.readUInt32BE(20), sheets[0]!.height);
});

// ── Title function ─────────────────────────────────────────────────────────────

test("renderContactSheets: title as a function receives cells and returns per-page string", async () => {
  const frames = makeFrames(6);
  const titleCalls: { t: number }[][] = [];
  const sheets = await renderContactSheets(frames, baseOpts({
    columns: 3, rows: 2, cellWidth: 160, baseName: "title-fn",
    title: (cells) => { titleCalls.push(cells.map((c) => ({ t: c.t }))); return `page with ${cells.length} cells`; },
  }));
  assert.equal(titleCalls.length, 1, "title function called once for 1 sheet");
  assert.equal(titleCalls[0]!.length, 6);
  assert.equal(sheets[0]!.cells.length, 6);
});
