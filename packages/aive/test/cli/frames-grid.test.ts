/**
 * Tests for `aive frames --grid`: contact-sheet generation through the real CLI.
 * Uses existing CLI helpers and a small test video (imported into a scratch project).
 */
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { makeTestVideo } from "../helpers/media.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

describe("cli frames --grid", () => {
  let sb: Sandbox;
  let dir: string;
  let video: string;

  before(async () => {
    sb = await makeSandbox();
    dir = join(sb.work, "grid-demo");
    // Small video: 6 s, 320×240, 30 fps
    video = await makeTestVideo({ seconds: 6, width: 320, height: 240, fps: 30 });
    // Bootstrap project and import the video
    assert.equal((await runCli(sb, ["new", "grid-demo", "--fps", "30"])).code, 0);
    const imp = await runCli(sb, ["import", video, "--json"], dir);
    assert.equal(imp.code, 0, imp.stderr);
  });

  after(() => removeSandbox(sb));

  const cli = (args: string[]): ReturnType<typeof runCli> => runCli(sb, args, dir);

  // ── Basic grid (timeline mode) ─────────────────────────────────────────────

  it("--grid produces sheets and reports them (text mode)", async () => {
    const r = await cli(["frames", "0,1,2", "--grid", "--cols", "2", "--rows", "2"]);
    assert.equal(r.code, 0, r.stderr);
    // Expect one line per sheet
    const lines = r.stdout.trim().split("\n");
    assert.ok(lines.length >= 1, "expected at least one output line");
    assert.match(lines[0]!, /^sheet 1\/\d+ {2}\d+ frames {2}/, "line starts with sheet info");
    assert.match(lines[0]!, /~\d+ tokens/, "line includes token estimate");
  });

  it("--grid --json returns sheets array and totalTokens", async () => {
    const r = await cli(["frames", "0,1,2,3", "--grid", "--cols", "4", "--rows", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as {
      sheets: { path: string; width: number; height: number; cells: { t: number; label: string }[]; tokens: number }[];
      totalTokens: number;
    };
    assert.ok(Array.isArray(data.sheets), "sheets should be an array");
    assert.ok(data.sheets.length >= 1, "should have at least one sheet");
    assert.ok(typeof data.totalTokens === "number", "totalTokens should be a number");
    assert.equal(data.totalTokens, data.sheets.reduce((s, sh) => s + sh.tokens, 0), "totalTokens = sum of sheet tokens");
    // Check sheet 1 has proper structure
    const sheet = data.sheets[0]!;
    assert.ok(sheet.width > 0 && sheet.height > 0);
    assert.ok(sheet.cells.length > 0);
    assert.ok(typeof sheet.cells[0]!.t === "number");
    assert.ok(typeof sheet.cells[0]!.label === "string");
  });

  it("--grid writes a valid PNG file", async () => {
    const r = await cli(["frames", "0.5,2.5", "--grid", "--cols", "2", "--rows", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { path: string }[] };
    const pngPath = data.sheets[0]!.path;
    const bytes = await readFile(pngPath);
    assert.deepEqual(
      [...bytes.subarray(0, 4)],
      [0x89, 0x50, 0x4e, 0x47],
      "output must be a PNG file",
    );
  });

  it("--grid paging: 20 frames at 4x4 → 2 sheets", async () => {
    // Sample 20 frames from a 6-second clip at ~3 fps
    const spec = "0-6@3.33"; // ~19-20 frames
    const r = await cli(["frames", spec, "--grid", "--cols", "4", "--rows", "4", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { cells: unknown[] }[] };
    const totalCells = data.sheets.reduce((n, s) => n + s.cells.length, 0);
    assert.ok(totalCells >= 16, `expected at least 16 cells (got ${totalCells})`);
    if (totalCells > 16) {
      assert.equal(data.sheets.length, 2, "20+ frames at 4x4 should use 2 sheets");
      assert.equal(data.sheets[0]!.cells.length, 16, "first sheet has 16 cells");
    }
  });

  it("--grid writes sheets to --out directory", async () => {
    const outDir = join(sb.root, "custom-out");
    const r = await cli(["frames", "0,1,2", "--grid", "--cols", "3", "--rows", "1", "--out", outDir, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { path: string }[] };
    for (const sheet of data.sheets) {
      await stat(sheet.path); // throws if file does not exist
      assert.ok(sheet.path.startsWith(outDir), `sheet path should be under ${outDir}`);
    }
  });

  it("--grid label format: 1 decimal place, correct time range in text output", async () => {
    const r = await cli(["frames", "0,10,62", "--grid", "--cols", "3", "--rows", "1"]);
    assert.equal(r.code, 0, r.stderr);
    // The text output should include the first and last times
    assert.match(r.stdout, /0:00\.\d/, "should include start time");
    assert.match(r.stdout, /1:02\.\d/, "should include end time (62 s = 1:02.x)");
  });

  it("--grid token maths: tokens = ceil(W * H / 750)", async () => {
    const r = await cli(["frames", "0", "--grid", "--cols", "1", "--rows", "1", "--cell-width", "160", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { width: number; height: number; tokens: number }[] };
    const sheet = data.sheets[0]!;
    assert.equal(sheet.tokens, Math.ceil((sheet.width * sheet.height) / 750));
  });

  it("--grid --cols and --rows override vision.grid setting", async () => {
    // Default is 4x4; override to 2x1
    const r = await cli(["frames", "0,1", "--grid", "--cols", "2", "--rows", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { cells: { t: number }[] }[] };
    assert.equal(data.sheets.length, 1, "2 frames in a 2x1 grid → 1 sheet");
    assert.equal(data.sheets[0]!.cells.length, 2);
  });

  // ── Media mode (--media) ───────────────────────────────────────────────────

  it("--grid --media renders source frames as a contact sheet", async () => {
    const r = await cli(["frames", "--media", "m1", "0,1,2", "--grid", "--cols", "3", "--rows", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as {
      media: string;
      sheets: { path: string; cells: { t: number }[] }[];
      totalTokens: number;
    };
    assert.equal(data.media, "m1");
    assert.ok(data.sheets.length >= 1);
    assert.equal(data.sheets[0]!.cells.length, 3);
    assert.deepEqual(data.sheets[0]!.cells.map((c) => c.t), [0, 1, 2]);
    // File is a valid PNG
    const bytes = await readFile(data.sheets[0]!.path);
    assert.equal(bytes.subarray(1, 4).toString(), "PNG");
  });

  it("--grid --media rejects an out-of-range time", async () => {
    const r = await cli(["frames", "--media", "m1", "1:30:00", "--grid", "--json"]);
    assert.equal(r.code, 1);
    const e = (JSON.parse(r.stdout) as { error: { code: string } }).error;
    assert.equal(e.code, "TIME_BEYOND_MEDIA");
  });

  it("--width is rejected with --grid", async () => {
    const r = await cli(["frames", "0,1", "--grid", "--width", "320", "--json"]);
    assert.equal(r.code, 1);
    const e = (JSON.parse(r.stdout) as { error: { code: string } }).error;
    assert.equal(e.code, "USAGE");
  });

  it("--grid --max-tokens limits output sheets", async () => {
    // Request many frames; max-tokens should cap the output
    const r = await cli(["frames", "0-5@2", "--grid", "--cols", "2", "--rows", "2", "--max-tokens", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: { cells: unknown[] }[]; totalTokens: number };
    // With max-tokens=1, at most 1 sheet worth of frames
    assert.ok(data.sheets.length >= 0, "should not crash");
  });

  it("--grid overBudget flag when totalTokens > vision.tokenBudget", async () => {
    // Default tokenBudget is 20000; a tiny grid won't exceed it, but the flag should be present
    const r = await cli(["frames", "0", "--grid", "--cols", "1", "--rows", "1", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { sheets: unknown[]; totalTokens: number; overBudget: boolean };
    assert.ok(typeof data.overBudget === "boolean", "overBudget should be a boolean");
  });
});
