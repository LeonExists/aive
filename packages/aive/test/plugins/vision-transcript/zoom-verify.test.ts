/**
 * `aive vision zoom` (source frames at a higher rate) and `aive vision verify` (frames of the edited timeline) through
 * the real CLI on the talk fixture. One import (no hooks: neither command needs the index), one project; the tests build
 * on each other. Nothing here transcribes, so the run stays light.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../../../src/compositor/png.ts";
import { renderFrame } from "../../../src/compositor/frames.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import type { Clip } from "../../../src/core/types.ts";
import { estimateSheetTokens, planZoom } from "../../../plugins/vision-transcript/look.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Run, type Sandbox } from "../../cli/cli-helpers.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const skip = fs.existsSync(TALK) ? false : "run `node scripts/make-fixtures.mjs --talk` first";

interface Sheet { path: string; tokens: number; width: number; height: number; cells: { t: number; label: string; clip?: string }[] }
interface ZoomData { media: string; timeSpace: string; range: [number, number]; fps: number; requestedFps: number; lowered: boolean; tokens: number; tokenBudget: number; sheets: (Sheet & { t0: number; t1: number })[] }
interface VerifyData { version: number; timeSpace: string; mode: string; page: number; pages: number; cuts?: { n: number; time: number; before: string; after: string; frame: number; seamless: boolean }[]; totalCuts?: number; sheets: Sheet[] }

describe("planZoom and estimateSheetTokens (pure)", () => {
  test("the wanted rate is kept when the sheets fit, else lowered to the best rate that fits", () => {
    const keep = planZoom(3, 10, 16, 1300, 20000);
    assert.deepEqual([keep.fps, keep.frames, keep.sheets, keep.lowered], [10, 30, 2, false]);
    const low = planZoom(10, 4, 16, 1300, 1500);
    assert.equal(low.lowered, true);
    assert.equal(low.sheets, 1);
    assert.ok(low.frames <= 16 && low.fps <= 1.6 && low.fps > 1.4, `${low.fps} fps, ${low.frames} frames`);
    const tiny = planZoom(10, 4, 16, 1300, 10);
    assert.equal(tiny.sheets, 1, "one sheet is always allowed");
    const hour = planZoom(3600, 4, 16, 1300, 20000);
    assert.ok(hour.frames <= 16 * 15 && hour.lowered);
  });

  test("the estimate is an upper bound of what the sheet writer makes", () => {
    assert.equal(estimateSheetTokens(4, 4, 320, 9 / 16) <= 1600, true);
    assert.ok(estimateSheetTokens(4, 1, 320, 9 / 16) < estimateSheetTokens(4, 4, 320, 9 / 16));
  });
});

describe("aive vision zoom and verify", { skip }, () => {
  let sb: Sandbox;
  let project: string;
  const cli = (...args: string[]): Promise<Run> => runCli(sb, args, project);
  const json = async <T>(...args: string[]): Promise<T> => {
    const run = await cli(...args, "--json");
    assert.equal(run.code, 0, run.stderr || run.stdout);
    return jsonData(run) as T;
  };
  const fail = async (...args: string[]): Promise<{ code: string; message: string }> => {
    const run = await cli(...args, "--json");
    assert.equal(run.code, 1, run.stdout);
    return (JSON.parse(run.stdout) as { error: { code: string; message: string } }).error;
  };

  before(async () => {
    sb = await makeSandbox();
    for (const [key, value] of [["plugins.vision-transcript.threads", "2"], ["transcript.enabled", "false"]] as const) assert.equal((await runCli(sb, ["settings", "set", key, value])).code, 0);
    assert.equal((await runCli(sb, ["new", "p"])).code, 0);
    project = path.join(sb.work, "p");
    const imp = await cli("import", TALK, "--no-proxy", "--no-hooks");
    assert.equal(imp.code, 0, imp.stderr);
  });
  after(() => removeSandbox(sb));

  test("zoom: 4 fps over 3 s is 12 frames on one sheet, labelled in source time with distinct labels", async () => {
    const d = await json<ZoomData>("vision", "zoom", "m1", "65-68");
    assert.deepEqual([d.media, d.timeSpace, d.fps, d.lowered], ["m1", "source", 4, false]);
    assert.deepEqual(d.range, [65, 68]);
    assert.equal(d.sheets.length, 1);
    const sh = d.sheets[0]!;
    assert.equal(sh.cells.length, 12);
    assert.deepEqual(sh.cells.map((c) => c.t).slice(0, 4), [65, 65.25, 65.5, 65.75]);
    assert.equal(new Set(sh.cells.map((c) => c.label)).size, 12, "labels tell the frames apart");
    assert.equal(sh.cells[1]!.label, "1:05.25");
    assert.equal(sh.path, path.join(project, ".aive", "vision", "m1", "zoom", path.basename(sh.path)));
    const png = decodePng(fs.readFileSync(sh.path));
    assert.deepEqual([png.width, png.height], [sh.width, sh.height]);
    assert.ok(sh.tokens <= estimateSheetTokens(4, 4, 320, 9 / 16), "the estimate is an upper bound");
    const human = await cli("vision", "zoom", "m1", "65-68");
    assert.match(human.stdout, /^m1 talk-3m\.mp4 · zoom · source time 1:05\.00–1:08\.00 · 4 fps · 12 frames · 1 sheet \(~[\d,]+ tokens\)\n/);
    assert.match(human.stdout, /sheet 1\/1: .*-001\.png {2}\(source 1:05\.00–1:07\.75, 12 frames, ~[\d,]+ tokens\)/);
  });

  test("zoom: a small token budget lowers the rate and says so; --fps and the range are checked", async () => {
    const one = Math.ceil(estimateSheetTokens(4, 4, 320, 9 / 16));
    const d = await json<ZoomData>("vision", "zoom", "m1", "70-78", "--fps", "4", "--max-tokens", String(one));
    assert.equal(d.lowered, true);
    assert.equal(d.requestedFps, 4);
    assert.equal(d.sheets.length, 1);
    assert.ok(d.fps < 2.01 && d.fps >= 1.9, `${d.fps} fps`);
    assert.ok(d.sheets[0]!.cells.length <= 16);
    assert.ok(d.tokens <= d.tokenBudget);
    const human = await cli("vision", "zoom", "m1", "70-78", "--max-tokens", String(one));
    assert.match(human.stdout, /Lowered from 4 to 2 fps so the sheets fit [\d,]+ tokens/);
    assert.equal((await fail("vision", "zoom", "m1", "70-78", "--fps", "20")).code, "USAGE");
    assert.equal((await fail("vision", "zoom", "m1", "5:00-5:10")).code, "RANGE_OUTSIDE_MEDIA");
    assert.equal((await fail("vision", "zoom", "m9", "1-2")).code, "MEDIA_NOT_FOUND");
    const edge = await json<ZoomData>("vision", "zoom", "m1", "178-200", "--fps", "1");
    assert.deepEqual(edge.range, [178, 180], "the range ends at the end of the media");
    assert.equal(edge.sheets[0]!.cells.length, 2);
  });

  test("zoom: a start written to the millisecond (65.033 for the frame at 65.0333) shows that frame, the phone scene, not the chart before it", async () => {
    const d = await json<ZoomData>("vision", "zoom", "m1", "1:05.033-1:06", "--fps", "4");
    const sh = d.sheets[0]!;
    assert.equal(sh.cells[0]!.t, 65.033);
    const png = decodePng(fs.readFileSync(sh.path));
    const cw = (png.width - 4) / 4 - 4;
    const ch = Math.round((cw * 9) / 16);
    const titleH = png.height - 4 - (ch + 4);
    const mean = (col: number): number[] => {
      const x0 = 4 + col * (cw + 4);
      const y0 = titleH + 4;
      const sum = [0, 0, 0];
      let n = 0;
      for (let y = y0 + Math.floor(ch * 0.4); y < y0 + ch; y++) for (let x = x0; x < x0 + cw; x++) { for (let k = 0; k < 3; k++) sum[k]! += png.data[(y * png.width + x) * 4 + k]!; n++; }
      return sum.map((v) => v / n);
    };
    const orange = (m: number[]): number => m[0]! - m[2]!; // the phone scene is orange (~196), the chart before it white
    assert.ok(orange(mean(0)) > 120, `first cell ${mean(0)}`);
    assert.ok(orange(mean(1)) > 120, `second cell ${mean(1)}`);
  });

  // Three clips from three different scenes, out of source order; c1 ends off a whole second so the cut is not on a round time.
  const clips: Clip[] = [
    { id: "c1", media: "m1", in: 133, out: 137.733, at: 0 }, // dark teal card
    { id: "c2", media: "m1", in: 70, out: 75, at: 4.733 }, // orange phone scene
    { id: "c3", media: "m1", in: 100, out: 105, at: 9.733 }, // light grey whiteboard (in-points stay clear of the scene changes)
  ];

  test("verify --cuts: one row of four per cut with the right timeline times and clip ids", async () => {
    const p = await readProject(project);
    (p.tracks[0] as { clips: Clip[] }).clips = clips;
    await writeProject(project, p);
    const d = await json<VerifyData>("vision", "verify", "--cuts");
    assert.deepEqual([d.timeSpace, d.mode, d.page, d.pages, d.totalCuts], ["timeline", "cuts", 1, 1, 2]);
    assert.deepEqual(d.cuts!.map((c) => [c.before, c.after, c.frame, c.seamless]), [["c1", "c2", 142, false], ["c2", "c3", 292, false]]);
    assert.ok(d.version >= 2, "the manual edit was saved as a version first");
    assert.equal(d.sheets.length, 1);
    const cells = d.sheets[0]!.cells;
    assert.deepEqual(cells.map((c) => c.label), [
      "0:03.73 c1", "0:04.70 c1|", "|c2 0:04.73", "0:05.73 c2",
      "0:08.73 c2", "0:09.70 c2|", "|c3 0:09.73", "0:10.73 c3",
    ]);
    assert.deepEqual(cells.map((c) => c.clip), ["c1", "c1", "c2", "c2", "c2", "c2", "c3", "c3"]);
    assert.ok(Math.abs(cells[1]!.t - 141 / 30) < 1e-6 && Math.abs(cells[2]!.t - 142 / 30) < 1e-6, "the cells around the cut are one frame apart");
    const human = await cli("vision", "verify");
    assert.match(human.stdout, new RegExp(`^timeline v${d.version} · 0:14\\.73 · timeline time · 2 cuts · page 1 of 1 · 1 sheet \\(~[\\d,]+ tokens\\)\\n`));
    assert.match(human.stdout, /cut 1: c1 → c2 at 0:04\.73\ncut 2: c2 → c3 at 0:09\.73\n/);
    assert.match(human.stdout, new RegExp(`sheet 1/1: ${path.join(project, ".aive", "vision", "_verify").replaceAll("\\", "\\\\")}`.replaceAll(".", "\\.")));
  });

  test("verify --cuts: the picture in the after cell is the next clip's frame (matches a renderFrame of it), not the previous clip's", async () => {
    const d = await json<VerifyData>("vision", "verify", "--cuts");
    const sheet = d.sheets[0]!;
    const png = decodePng(fs.readFileSync(sheet.path));
    const proj = await readProject(project);
    const { width: ow, height: oh } = proj.output;
    // Sheet layout: 4 px gutters; title bar above the grid; the last sheet is trimmed to the rows used (2 cuts).
    const cw = (png.width - 4) / 4 - 4;
    const ch = Math.round((cw * oh) / ow);
    const titleH = png.height - 4 - 2 * (ch + 4);
    assert.ok(titleH > 0 && titleH < 60, `title bar ${titleH} px`);
    const meanOf = (rgba: Uint8Array, w: number, x0: number, y0: number, x1: number, y1: number): number[] => {
      const sum = [0, 0, 0];
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { for (let k = 0; k < 3; k++) sum[k]! += rgba[(y * w + x) * 4 + k]!; n++; }
      return sum.map((s) => s / n);
    };
    const cell = (row: number, col: number): number[] => {
      const x = 4 + col * (cw + 4);
      const y = titleH + 4 + row * (ch + 4);
      return meanOf(png.data, png.width, x + Math.floor(cw * 0.05), y + Math.floor(ch * 0.3), x + Math.floor(cw * 0.95), y + Math.floor(ch * 0.95));
    };
    const expected = async (frame: number): Promise<number[]> => {
      const img = await renderFrame(project, proj, frame);
      return meanOf(img, ow, Math.floor(ow * 0.05), Math.floor(oh * 0.3), Math.floor(ow * 0.95), Math.floor(oh * 0.95));
    };
    const close = (x: number[], y: number[]): number => Math.max(...x.map((v, k) => Math.abs(v - y[k]!)));
    for (const [row, before, after] of [[0, 141, 142], [1, 291, 292]] as const) {
      const [cellBefore, cellAfter] = [cell(row, 1), cell(row, 2)];
      assert.ok(close(cellAfter, await expected(after)) < 14, `row ${row} after-cell ${cellAfter} vs frame ${after} ${await expected(after)}`);
      assert.ok(close(cellBefore, await expected(before)) < 14, `row ${row} before-cell`);
      assert.ok(close(cellAfter, await expected(before)) > 20, `the after cell is not the previous clip's picture: ${cellAfter} vs ${await expected(before)}`);
    }
  });

  test("verify times and a range@fps: cells are labelled in timeline time with the top clip; out-of-range pages are errors", async () => {
    const t = await json<VerifyData>("vision", "verify", "4.7,4.75,12");
    assert.deepEqual(t.sheets[0]!.cells.map((c) => c.label), ["0:04.70 c1", "0:04.73 c2", "0:12.00 c3"], "times snap to the frame that shows them");
    const r = await json<VerifyData>("vision", "verify", "4-5.5@2");
    assert.deepEqual(r.sheets[0]!.cells.map((c) => c.label), ["0:04.00 c1", "0:04.50 c1", "0:05.00 c2"]);
    assert.equal((await fail("vision", "verify", "--cuts", "1,2")).code, "USAGE");
    assert.equal((await fail("vision", "verify", "--cuts", "--page", "3")).code, "PAGE_OUT_OF_RANGE");
    assert.equal((await fail("vision", "verify", "x")).code, "TIME_INVALID");
  });

  test("verify --cuts pages by the token budget (--page N, and how many pages there are); a timeline without cuts says so", async () => {
    // One cut per sheet (grid 4x1) and a budget of one sheet: two cuts are two pages.
    assert.equal((await cli("settings", "set", "vision.grid", "4x1", "--project")).code, 0);
    const p1 = await json<VerifyData>("vision", "verify", "--cuts", "--max-tokens", "1");
    assert.deepEqual([p1.page, p1.pages, p1.cuts!.length, p1.cuts![0]!.n], [1, 2, 1, 1]);
    const human = await cli("vision", "verify", "--cuts", "--page", "2", "--max-tokens", "1");
    assert.match(human.stdout, /page 2 of 2/);
    assert.match(human.stdout, /cut 2: c2 → c3/);
    assert.doesNotMatch(human.stdout, /cut 1:/);
    const p = await readProject(project);
    (p.tracks[0] as { clips: Clip[] }).clips = [{ id: "c1", media: "m1", in: 0, out: 5, at: 0 }, { id: "c2", media: "m1", in: 5, out: 10, at: 5 }];
    await writeProject(project, p);
    const same = await cli("vision", "verify", "--cuts");
    assert.match(same.stdout, / 1 cut /, "a split of continuous footage is still a place to check");
    assert.match(same.stdout, /cut 1: c1 → c2 at 0:05\.00 \(same media, source continues: a split, not a jump\)/);
    (p.tracks[0] as { clips: Clip[] }).clips = [{ id: "c1", media: "m1", in: 0, out: 5, at: 0 }, { id: "c2", media: "m1", in: 5, out: 10, at: 5 }, { id: "c3", media: "m1", in: 100, out: 105, at: 10 }];
    await writeProject(project, p);
    const mixed = await json<VerifyData>("vision", "verify", "--cuts");
    assert.deepEqual(mixed.cuts!.map((c) => [c.n, c.before, c.after, c.seamless]), [[1, "c2", "c3", false], [2, "c1", "c2", true]], "jumps first, splits of continuous footage last");
    assert.deepEqual(mixed.sheets.flatMap((sh) => sh.cells).map((c) => (c as { cut?: number }).cut), [1, 1, 1, 1, 2, 2, 2, 2], "each cell names its cut");
    (p.tracks[0] as { clips: Clip[] }).clips = [{ id: "c1", media: "m1", in: 0, out: 5, at: 0 }];
    await writeProject(project, p);
    const none = await json<VerifyData>("vision", "verify");
    assert.deepEqual([none.cuts, none.sheets], [[], []]);
    assert.match((await cli("vision", "verify")).stdout, /no cuts between clips/);
  });
});
