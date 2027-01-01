/**
 * The vision index: pure timeline helpers, and indexing the talk fixture (shots, index sheets, timeline.md, descriptions).
 * No Whisper here (transcript.enabled is false, a synthetic transcript is stored where needed); `command.test.ts` runs the real one.
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analysisDir, writeAnalysis } from "../../../src/core/analysis.ts";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import { newProject } from "../../../src/core/scaffold.ts";
import type { MediaInfo, Shot, Transcript } from "../../../src/core/types.ts";
import { decodePng } from "../../../src/compositor/png.ts";
import { describeShots, indexMedia, loadIndex, readSettings, viewTimeline, type IndexMedia } from "../../../plugins/vision-transcript/indexer.ts";
import { attachDescriptions, bestShot, cellRefText, cellRefs, clock, covers, planPasses, renderTimeline, saidPerShot, sheetRange, type Description, type IndexSheet, type TimelineInput } from "../../../plugins/vision-transcript/timeline.ts";
import plugin, { importHook } from "../../../plugins/vision-transcript/index.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const haveTalk = fs.existsSync(TALK) && fs.existsSync(TRUTH);
const skip = haveTalk ? false : "run `node scripts/make-fixtures.mjs --talk` first";

const shot = (n: number, t0: number, t1: number): Shot => ({ n, t0, t1, score: 50 });
const desc = (t0: number, t1: number, text: string, at = "2027-01-01T00:00:00.000Z"): Description => ({ t0, t1, text, by: "claude", at });

describe("clock", () => {
  test("m:ss.s and h:mm:ss.s, rounded to a tenth", () => {
    assert.equal(clock(65), "1:05.0");
    assert.equal(clock(0), "0:00.0");
    assert.equal(clock(59.96), "1:00.0");
    assert.equal(clock(3723.44), "1:02:03.4");
  });
});

describe("bestShot / attachDescriptions / covers", () => {
  const shots = [shot(1, 0, 30), shot(2, 30, 65), shot(3, 65, 95)];
  test("the shot with the largest overlap; ties to the earlier; none outside", () => {
    assert.equal(bestShot(shots, 66, 90), 3);
    assert.equal(bestShot(shots, 25, 40), 2);
    assert.equal(bestShot(shots, 20, 40), 1); // 10 s in shot 1 vs 10 s in shot 2: the earlier
    assert.equal(bestShot(shots, 100, 110), undefined);
  });
  test("every description overlapping a shot belongs to it, so descriptions follow their moments through a re-scan", () => {
    const written = [desc(0, 30, "a presenter"), desc(30, 65, "a chart"), desc(65, 95, "a phone")];
    const coarse = [shot(1, 0, 95)];
    assert.deepEqual(attachDescriptions(coarse, written).get(1)?.map((d) => d.text), ["a presenter", "a chart", "a phone"]);
    const rescanned = [shot(1, 0, 28), shot(2, 28, 66), shot(3, 66, 96)];
    const m = attachDescriptions(rescanned, written);
    assert.deepEqual([...m].map(([n, ds]) => [n, ds.map((d) => d.text)]), [[1, ["a presenter"]], [2, ["a presenter", "a chart", "a phone"]], [3, ["a phone"]]]);
    // a boundary that differs by a frame does not attach the neighbour
    assert.deepEqual(attachDescriptions([shot(1, 0, 30.033), shot(2, 30.033, 65)], [desc(30.033, 65, "a chart")]).get(1), undefined);
  });
  test("a description replaces another only when it covers its whole range (0.1 s tolerance)", () => {
    assert.equal(covers({ t0: 0, t1: 95 }, { t0: 30, t1: 65 }), true);
    assert.equal(covers({ t0: 65, t1: 95 }, { t0: 65.05, t1: 95 }), true);
    assert.equal(covers({ t0: 65, t1: 95 }, { t0: 60, t1: 95 }), false);
    assert.equal(covers({ t0: 66, t1: 90 }, { t0: 65, t1: 95 }), false);
  });
});

describe("planPasses / cellRefs / sheetRange", () => {
  test("consecutive sheets fill a pass up to the budget; an oversized sheet gets its own", () => {
    assert.deepEqual(planPasses([{ tokens: 800 }, { tokens: 800 }, { tokens: 800 }], 1700), [{ sheets: [1, 2], tokens: 1600 }, { sheets: [3], tokens: 800 }]);
    assert.deepEqual(planPasses([{ tokens: 5000 }], 1000), [{ sheets: [1], tokens: 5000 }]);
    assert.deepEqual(planPasses([], 1000), []);
  });
  test("cell references per sheet, 1-based", () => {
    const sheets = [{ cellShots: [1, 2, 3, 3, 3] }, { cellShots: [3, 3, 4] }] as IndexSheet[];
    assert.equal(cellRefText(cellRefs(sheets, 3)), "sheet 1 cells 3–5, sheet 2 cells 1–2");
    assert.equal(cellRefText(cellRefs(sheets, 2)), "sheet 1 cell 2");
    assert.equal(cellRefText(cellRefs(sheets, 9)), "");
  });
  test("a sheet's time range runs from its first cell to the end of the last shot it shows", () => {
    const sheet = { cells: [{ t: 0, label: "" }, { t: 100, label: "" }, { t: 120, label: "" }], cellShots: [1, 4, 4] };
    assert.deepEqual(sheetRange(sheet, [{ n: 1, t1: 30 }, { n: 4, t1: 130.033 }]), { t0: 0, t1: 130.033 });
    assert.deepEqual(sheetRange({ cells: [{ t: 5, label: "" }], cellShots: [9] }, []), { t0: 5, t1: 5 });
  });
});

describe("renderTimeline", () => {
  const transcript: Transcript = {
    language: "en", model: "base",
    words: [{ w: "Hello", t0: 1, t1: 1.4, p: 1 }, { w: "there.", t0: 1.5, t1: 2, p: 1 }, { w: "Bye.", t0: 70, t1: 70.5, p: 1 }],
    segments: [],
  };
  const sheets = [{ path: "/proj/.aive/vision/m1/sheets/index-001.png", tokens: 850, cellShots: [1, 2], cells: [{ t: 0, label: "" }, { t: 70, label: "" }], width: 0, height: 0, shots: [1, 2] }] as IndexSheet[];
  const base: TimelineInput = { id: "m1", name: "interview.mp4", duration: 180, projectDir: "/proj", shots: [shot(1, 0, 65), shot(2, 65, 180)], sheets, transcript, transcriptOff: false, descriptions: [desc(65, 180, "a person looking down\nat a phone")] };

  test("header, sheet files, one block per shot with picture and said lines, footer", () => {
    const text = renderTimeline(base);
    assert.equal(text.split("\n").slice(0, 4).join("\n").replace(/Text: ~\d+ tokens/, "Text: ~N tokens"), [
      "# m1 · interview.mp4 · 3:00.0 · source time",
      "Transcript: base, en · Shots: 2 · Sheets: 1 (~850 tokens) · Text: ~N tokens",
      "",
      "Sheets (images; paths relative to the project folder):",
    ].join("\n"));
    assert.equal(text.split("\n").slice(4).join("\n"), [
      "  1: .aive/vision/m1/sheets/index-001.png · 0:00.0–3:00.0 · shots 1-2 · ~850 tokens",
      "",
      "## #1 · 0:00.0–1:05.0 (65.0 s) · sheet 1 cell 1",
      "Picture: (not described yet)",
      'Said: "Hello there."',
      "",
      "## #2 · 1:05.0–3:00.0 (115.0 s) · sheet 1 cell 2",
      "Picture: a person looking down at a phone",
      'Said: "Bye."',
      "",
      "Word times: aive transcript m1 --range a-b · Closer look: aive vision zoom m1 a-b",
      "",
    ].join("\n"));
  });
  test("the header's token estimate is the text's characters / 4", () => {
    const text = renderTimeline(base);
    const n = Number(/Text: ~([\d,]+) tokens/.exec(text)![1]!.replace(",", ""));
    assert.ok(Math.abs(n - text.length / 4) <= 3, `${n} vs ${text.length / 4}`);
  });
  test("several descriptions on one shot are listed with their time ranges", () => {
    const text = renderTimeline({ ...base, shots: [shot(1, 0, 180)], descriptions: [desc(30, 65, "a chart"), desc(0, 30, "a presenter"), desc(65.5, 95, "a phone")] });
    assert.match(text, /\nPicture: \[0:00–0:30\] a presenter; \[0:30–1:05\] a chart; \[1:05\.5–1:35\] a phone\n/);
  });
  test("only some shots: listed shots and their sheets, with the note", () => {
    const text = renderTimeline({ ...base, only: new Set([2]), filterNote: "Showing shots 2 of 2" });
    assert.match(text, /\nShowing shots 2 of 2\n/);
    assert.doesNotMatch(text, /## #1 /);
    assert.match(text, /## #2 /);
  });
  test("saidPerShot uses word midpoints and the last shot keeps the words at its very end", () => {
    const m = saidPerShot([shot(1, 0, 10), shot(2, 10, 20)], { ...transcript, words: [{ w: "a", t0: 9.9, t1: 10.3, p: 1 }, { w: "b", t0: 19.9, t1: 20.3, p: 1 }] });
    assert.equal(m.get(1), undefined);
    assert.equal(m.get(2), "a b");
  });
  test("quotes around spoken text are dropped and inner double quotes become single ones", () => {
    const t = { ...transcript, words: [{ w: '"Hello,', t0: 1, t1: 1.4, p: 1 }, { w: 'say "hi"', t0: 1.5, t1: 1.8, p: 1 }, { w: 'there."', t0: 1.9, t1: 2, p: 1 }] };
    assert.match(renderTimeline({ ...base, transcript: t }), /\nSaid: "Hello, say 'hi' there\."\n/);
  });
  test("no transcript: no Said lines and the header says why, including a failure", () => {
    const text = renderTimeline({ ...base, transcript: null, transcriptOff: true });
    assert.match(text, /Transcript: off/);
    assert.doesNotMatch(text, /Said:/);
    assert.match(renderTimeline({ ...base, transcript: null }), /Transcript: not available/);
    assert.match(renderTimeline({ ...base, transcript: null, transcriptError: 'Whisper model "base" is not installed' }), /Transcript: failed \(Whisper model 'base' is not installed\)/);
    assert.match(renderTimeline({ ...base, transcriptError: "boom" }), /Transcript: base, en \(update failed: boom\)/);
  });
  test("audio only: transcript by segment", () => {
    const text = renderTimeline({ ...base, shots: [], sheets: [], transcript: { ...transcript, segments: [{ t0: 1, t1: 2, text: "Hello there.", words: [0, 2] }] } });
    assert.match(text, /Shots: 0 · Sheets: 0/);
    assert.match(text, /No picture \(audio only\)\.\n\n## Transcript\n0:01\.0–0:02\.0 "Hello there\."\n/);
  });
});

describe("readSettings", () => {
  test("defaults when nothing is set; the grid is parsed; bad values fall back", () => {
    const s = readSettings(testContext());
    assert.deepEqual([s.columns, s.rows, s.cellWidth, s.baseFps, s.tokenBudget, s.transcriptEnabled, s.model, s.threads], [4, 4, 320, 0.1, 20000, true, "base", undefined]);
    const t = readSettings(testContext({ settings: { "vision.grid": "3x2", "plugins.vision-transcript.threads": 2 } }));
    assert.deepEqual([t.columns, t.rows, t.threads], [3, 2, 2]);
    assert.equal(readSettings(testContext({ settings: { "vision.grid": "nonsense" } })).columns, 4);
  });
});

describe("indexing the talk fixture", { skip }, () => {
  const truth = haveTalk ? (JSON.parse(fs.readFileSync(TRUTH, "utf8")) as { scenes: { n: number; t0: number; t1: number }[]; lines: { scene: number; text: string }[] }) : { scenes: [], lines: [] };
  let root: string;
  let dir: string;
  let info: MediaInfo;
  let settings: Record<string, unknown>;
  const ctx = (): PluginContext => testContext({ projectDir: dir, settings: () => settings });
  const media = (): IndexMedia => ({ id: "m1", file: TALK, projectDir: dir, ref: { path: TALK, info } });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-vision-"));
    dir = await newProject(root, "p");
    info = await testContext().aive.media.probe(TALK);
    const p = await readProject(dir);
    p.media["m1"] = { path: TALK, info };
    await writeProject(dir, p);
    settings = { "vision.grid": "4x4", "vision.cellWidth": 320, "vision.baseFps": 0.1, "vision.tokenBudget": 20000, "vision.sceneThreshold": 10, "transcript.enabled": false, "plugins.vision-transcript.threads": 2 };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** A transcript with one word per second in the middle of each scene, so `Said` lines are predictable. */
  async function storeTranscript(): Promise<void> {
    const words = truth.scenes.map((sc) => ({ w: `scene${sc.n}`, t0: sc.t0 + 5, t1: sc.t0 + 5.5, p: 1 }));
    const t: Transcript = { language: "en", model: "fake", words, segments: [] };
    await writeAnalysis(dir, "m1", "transcript", t, { fingerprint: info.fingerprint, params: { model: "fake" }, producer: "test" });
  }

  test("six shots at the truth cuts; index sheets carry time + shot labels, the shots they cover and token numbers", async () => {
    const r = await indexMedia(ctx(), media());
    assert.equal(r.shots.length, 6);
    r.shots.forEach((s, i) => {
      assert.ok(Math.abs(s.t0 - truth.scenes[i]!.t0) <= 1 / 30 + 1e-6, `shot ${s.n} starts at ${s.t0}`);
    });
    // 18 grid thumbnails (every 10 s) plus one per later shot start that is not on the grid.
    const cells = r.sheets.flatMap((s) => s.cells);
    assert.ok(cells.length >= 18 && cells.length <= 24, `${cells.length} cells`);
    assert.equal(r.sheets.length, Math.ceil(cells.length / 16));
    assert.deepEqual(r.sheets.map((s) => s.cells.length).slice(0, -1), r.sheets.slice(0, -1).map(() => 16));
    for (const sheet of r.sheets) {
      assert.ok(fs.existsSync(sheet.path), sheet.path);
      assert.equal(path.dirname(sheet.path), path.join(analysisDir(dir, "m1"), "sheets"));
      assert.match(path.basename(sheet.path), /^index-\d{3}\.png$/);
      const png = decodePng(fs.readFileSync(sheet.path));
      assert.deepEqual([png.width, png.height], [sheet.width, sheet.height]);
      assert.equal(sheet.tokens, Math.min(Math.ceil((sheet.width * sheet.height) / 750), 1600));
      assert.equal(sheet.cellShots.length, sheet.cells.length);
      assert.deepEqual(sheet.shots, [...new Set(sheet.cellShots)]);
      sheet.cells.forEach((c, i) => {
        assert.match(c.label, /^\d+:\d\d\.\d #\d$/, c.label);
        // A cut is reported one frame late by the scan (30.033 for a truth cut at 30), so a cell exactly on a cut may still belong to the shot before.
        const scenes = truth.scenes.filter((sc) => c.t >= sc.t0 - 1 / 30 - 1e-6 && c.t < sc.t1 + 1 / 30);
        assert.ok(scenes.some((sc) => sc.n === sheet.cellShots[i]), `cell ${c.label} is in scene ${scenes.map((x) => x.n).join("/")}`);
        assert.ok(c.label.endsWith(`#${sheet.cellShots[i]}`));
      });
    }
    assert.equal(r.tokens, r.sheets.reduce((n, s) => n + s.tokens, 0));
    assert.deepEqual(r.passes, planPasses(r.sheets, 20000));
    assert.equal(r.passes.length, 1);
    assert.equal(cells[0]!.label, "0:00.0 #1");
  });

  test("timeline.md has six shots with the truth time ranges, cell references and what is said", async () => {
    await storeTranscript();
    const r = await indexMedia(ctx(), media());
    const text = fs.readFileSync(r.timeline, "utf8");
    assert.equal(r.timeline, path.join(analysisDir(dir, "m1"), "timeline.md"));
    assert.match(text, /^# m1 · talk-3m\.mp4 · 3:00\.0 · source time\nTranscript: fake, en · Shots: 6 · Sheets: \d \(~[\d,]+ tokens\) · Text: ~\d+ tokens\n/);
    const blocks = text.split("\n## ").slice(1);
    assert.equal(blocks.length, 6);
    blocks.forEach((b, i) => {
      const sc = truth.scenes[i]!;
      const head = b.split("\n")[0]!;
      const re = new RegExp(`^#${sc.n} · ${clock(r.shots[i]!.t0).replace(".", "\\.")}–${clock(r.shots[i]!.t1).replace(".", "\\.")} \\(${(r.shots[i]!.t1 - r.shots[i]!.t0).toFixed(1)} s\\) · sheet \\d cells? \\d+`);
      assert.match(head, re);
      assert.ok(Math.abs(r.shots[i]!.t1 - sc.t1) <= 1 / 30 + 1e-6 || i === 5);
      assert.match(b, /\nPicture: \(not described yet\)\n/);
      assert.match(b, new RegExp(`\\nSaid: "scene${sc.n}"`));
    });
    assert.match(blocks[0]!, /^#1 · 0:00\.0–0:30\.0 \(30\.0 s\) · sheet 1 cells 1–4\n/); // grid thumbnails at 0, 10, 20 and 30 (the cut is reported a frame late)
  });

  test("describe by shot number and by time range; the timeline is regenerated each time", async () => {
    const r = await indexMedia(ctx(), media());
    const a = await describeShots(ctx(), media(), [{ target: 3, text: "a person looking down at a phone" }]);
    assert.equal(a.describedShots, 1);
    assert.match(fs.readFileSync(r.timeline, "utf8"), /## #3 [^\n]*\nPicture: a person looking down at a phone\n/);
    const b = await describeShots(ctx(), media(), [{ target: [100, 120], text: "a whiteboard with\nthree steps" }], "vision");
    assert.deepEqual(b.described.map((d) => d.shot), [4]);
    assert.equal(b.describedShots, 2);
    const text = fs.readFileSync(r.timeline, "utf8");
    assert.match(text, /## #4 [^\n]*\nPicture: a whiteboard with three steps\n/);
    assert.match(text, /## #1 [^\n]*\nPicture: \(not described yet\)\n/);
    const stored = (await loadIndex(ctx(), dir, "m1", info)).descriptions;
    assert.deepEqual(stored.map((d) => [d.t0, d.t1, d.by]), [[r.shots[2]!.t0, r.shots[2]!.t1, "claude"], [100, 120, "vision"]]);
    // Describing a shot again replaces its description (one per shot).
    await describeShots(ctx(), media(), [{ target: 3, text: "orange background, phone" }]);
    const again = (await loadIndex(ctx(), dir, "m1", info)).descriptions;
    assert.equal(again.length, 2);
    assert.equal(again.filter((d) => d.text === "orange background, phone").length, 1);
  });

  test("describe rejects unknown shots, bad ranges and empty text before writing anything", async () => {
    await assert.rejects(describeShots(ctx(), media(), [{ target: 1, text: "x" }]), /not indexed yet/);
    await indexMedia(ctx(), media());
    await assert.rejects(describeShots(ctx(), media(), [{ target: 3, text: "ok" }, { target: 9, text: "x" }]), (e: Error & { code?: string }) => e.code === "SHOT_NOT_FOUND");
    await assert.rejects(describeShots(ctx(), media(), [{ target: [50, 40], text: "x" }]), (e: Error & { code?: string }) => e.code === "BAD_RANGE");
    await assert.rejects(describeShots(ctx(), media(), [{ target: [500, 600], text: "x" }]), (e: Error & { code?: string }) => e.code === "BAD_RANGE");
    await assert.rejects(describeShots(ctx(), media(), [{ target: 2, text: "  " }]), (e: Error & { code?: string }) => e.code === "EMPTY_DESCRIPTION");
    assert.equal((await loadIndex(ctx(), dir, "m1", info)).descriptions.length, 0);
  });

  test("descriptions survive a forced re-index with another scene threshold, in both directions", async () => {
    await indexMedia(ctx(), media());
    await describeShots(ctx(), media(), [{ target: 1, text: "a presenter on blue" }, { target: [35, 60], text: "a revenue bar chart" }, { target: 3, text: "a person looking down at a phone" }]);
    settings["vision.sceneThreshold"] = 30; // the dark phone scene no longer splits: 3 shots
    const coarse = await indexMedia(ctx(), media(), { force: true });
    assert.equal(coarse.shots.length, 3);
    const picture = (text: string, n: number): RegExp => new RegExp(`## #${n} [^\\n]*\\nPicture: ${text}\\n`);
    let text = fs.readFileSync(coarse.timeline, "utf8");
    assert.match(text, picture("a presenter on blue", 1));
    assert.match(text, picture("a revenue bar chart", 2));
    assert.match(text, picture("a person looking down at a phone", 3)); // shots 3 to 6 became one shot, the phone moment is its biggest overlap
    settings["vision.sceneThreshold"] = 10;
    const fine = await indexMedia(ctx(), media(), { force: true });
    assert.equal(fine.shots.length, 6);
    text = fs.readFileSync(fine.timeline, "utf8");
    assert.match(text, picture("a presenter on blue", 1));
    assert.match(text, picture("a revenue bar chart", 2));
    assert.match(text, picture("a person looking down at a phone", 3));
    assert.equal((await loadIndex(ctx(), dir, "m1", info)).descriptions.length, 3, "force never touches descriptions");
  });

  test("a second index reuses everything: same sheet files, nothing rewritten", async () => {
    const first = await indexMedia(ctx(), media());
    const before = first.sheets.map((s) => fs.statSync(s.path).mtimeMs);
    const second = await indexMedia(ctx(), media());
    assert.deepEqual(second.sheets.map((s) => s.path), first.sheets.map((s) => s.path));
    assert.deepEqual(second.sheets.map((s) => fs.statSync(s.path).mtimeMs), before);
  });

  test("progress is reported per stage and a missing transcript model is a warning, not a failure", async () => {
    const seen: string[] = [];
    const base = ctx();
    const spy: PluginContext = { ...base, aive: { ...base.aive, progress: (label) => void seen.push(label), log: () => undefined }, setting: (k) => (k === "transcript.enabled" ? true : k === "transcript.model" ? "no-such-model" : settings[k]) };
    const r = await indexMedia(spy, media());
    assert.ok(seen.some((l) => l.endsWith(": pictures")) && seen.some((l) => l.endsWith(": transcript")) && seen.some((l) => l.endsWith(": sheets")), seen.join("|"));
    assert.equal(r.shots.length, 6);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0]!, /could not transcribe m1/);
    assert.equal(r.transcript, null);
    assert.match(fs.readFileSync(r.timeline, "utf8"), /Transcript: failed \(Whisper model/);
    assert.equal(r.transcriptError !== undefined, true);
  });

  test("cancelling stops the index", async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(indexMedia(testContext({ projectDir: dir, settings, signal: ac.signal }), media()));
  });
  test("all six descriptions stay visible when a coarse threshold makes one shot, and come back per shot", async () => {
    await indexMedia(ctx(), media());
    const texts = ["a presenter on blue", "a revenue bar chart", "a person looking down at a phone", "a whiteboard with steps", "a key finding card", "thanks for watching"];
    await describeShots(ctx(), media(), texts.map((text, i) => ({ target: i + 1, text })));
    settings["vision.sceneThreshold"] = 60; // one shot for the whole talk
    const one = await indexMedia(ctx(), media(), { force: true });
    assert.equal(one.shots.length, 1);
    const text = fs.readFileSync(one.timeline, "utf8");
    const picture = /\nPicture: ([^\n]*)\n/.exec(text)![1]!;
    const parts = picture.split("; ");
    assert.equal(parts.length, 6, picture);
    parts.forEach((part, i) => assert.ok(part.startsWith("[") && part.endsWith(texts[i]!), part));
    assert.match(parts[2]!, /^\[1:05(\.\d)?–1:35(\.\d)?\] a person/);
    assert.equal((await viewTimeline(ctx(), media())).shots[0]!.pictures.length, 6);
    settings["vision.sceneThreshold"] = 10;
    const six = await indexMedia(ctx(), media(), { force: true });
    assert.equal(six.shots.length, 6);
    const back = await viewTimeline(ctx(), media());
    assert.deepEqual(back.shots.map((e) => e.pictures.map((d) => d.text)), texts.map((t) => [t]));
    assert.doesNotMatch(fs.readFileSync(six.timeline, "utf8"), /Picture: \[/);
  });

  test("a failed --force keeps the old transcript and the reason shows in the timeline", async () => {
    await storeTranscript();
    settings["transcript.enabled"] = true;
    settings["transcript.model"] = "no-such-model";
    const r = await indexMedia(ctx(), media(), { force: true });
    assert.match(r.transcriptError ?? "", /no-such-model/);
    assert.equal((await loadIndex(ctx(), dir, "m1", info)).transcript?.model, "fake", "the old transcript is back");
    assert.equal(fs.existsSync(path.join(analysisDir(dir, "m1"), "transcript.json.old")), false);
    const text = fs.readFileSync(r.timeline, "utf8");
    assert.match(text, /Transcript: fake, en \(update failed: Whisper model 'no-such-model'/);
    assert.match(text, /Said: "scene3"/);
    // a later run without the problem removes the reason
    settings["transcript.enabled"] = false;
    const ok = await indexMedia(ctx(), media());
    assert.equal(ok.transcriptError, undefined);
    assert.doesNotMatch(fs.readFileSync(ok.timeline, "utf8"), /update failed/);
  });

  test("a damaged thumbnail names the file and the fix, and the old sheets stay", async () => {
    const first = await indexMedia(ctx(), media());
    const thumbs = path.join(analysisDir(dir, "m1"), "thumbs");
    const victim = path.join(thumbs, fs.readdirSync(thumbs).sort()[3]!);
    fs.writeFileSync(victim, "not a png at all");
    settings["vision.grid"] = "3x3"; // other layout: the sheets must be rebuilt from the thumbnails
    await assert.rejects(indexMedia(ctx(), media()), (e: Error & { code?: string; hint?: string }) => e.code === "THUMBNAIL_DAMAGED" && e.message.includes(victim) && /aive vision index m1 --force/.test(e.hint ?? ""));
    assert.ok(first.sheets.every((sh) => fs.existsSync(sh.path)), "the previous sheets are untouched");
    assert.equal((await loadIndex(ctx(), dir, "m1", info)).sheets.length, first.sheets.length);
    assert.deepEqual(fs.readdirSync(analysisDir(dir, "m1")).filter((n) => n.startsWith("sheets.new")), [], "no staging folder left");
    // --force makes the thumbnails again and repairs it
    const fixed = await indexMedia(ctx(), media(), { force: true });
    assert.equal(fixed.sheets.length, Math.ceil(fixed.sheets.flatMap((x) => x.cells).length / 9));
  });

  test("audio-only media are indexed with no shots: show and describe behave", async () => {
    const wav = path.join(root, "tone.wav");
    await ctx().aive.ffmpeg.run(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", wav]);
    const audio = await ctx().aive.media.probe(wav);
    const m: IndexMedia = { id: "m2", file: wav, projectDir: dir, ref: { path: wav, info: audio } };
    const r = await indexMedia(ctx(), m);
    assert.deepEqual([r.shots.length, r.sheets.length], [0, 0]);
    const stored = await loadIndex(ctx(), dir, "m2", audio);
    assert.deepEqual(stored.shots, [], "indexed: an empty shot list, not missing");
    const view = await viewTimeline(ctx(), m);
    assert.match(view.text, /Shots: 0 · Sheets: 0/);
    assert.match(view.text, /No picture \(audio only\)/);
    await assert.rejects(describeShots(ctx(), m, [{ target: 1, text: "x" }]), (e: Error & { code?: string }) => e.code === "NO_PICTURE");
  });

  test("viewTimeline cuts down to a source range or to shot numbers and says so", async () => {
    await indexMedia(ctx(), media());
    const range = await viewTimeline(ctx(), media(), { range: [70, 100] });
    assert.deepEqual(range.shots.map((e) => e.n), [3, 4]);
    assert.match(range.text, /\nShowing shots 3-4 of 6, source time 1:10\.0–1:40\.0\n/);
    assert.doesNotMatch(range.text, /## #2 /);
    assert.ok(range.sheets.length >= 1 && range.sheets.length <= 2);
    const some = await viewTimeline(ctx(), media(), { shots: [6, 6] });
    assert.deepEqual(some.shots.map((e) => [e.n, e.sheetCells.length > 0]), [[6, true]]);
    assert.match(some.text, /Showing shots 6 of 6\n/);
    await assert.rejects(viewTimeline(ctx(), media(), { range: [500, 600] }), (e: Error & { code?: string }) => e.code === "NO_SHOTS_IN_RANGE");
  });

  test("the import hook indexes, and throws TRANSCRIBE_FAILED (with a hint) after the index is complete when the transcript could not be made", async () => {
    settings["transcript.enabled"] = true;
    settings["transcript.model"] = "no-such-model";
    await assert.rejects(
      importHook({ id: "m1", file: TALK, projectDir: dir, reused: false, ref: { path: TALK, info } }, ctx()),
      (e: Error & { code?: string; hint?: string }) => e.code === "TRANSCRIBE_FAILED" && /transcript\.enabled false/.test(e.hint ?? "") && /no-such-model/.test(e.message),
    );
    const text = fs.readFileSync(path.join(analysisDir(dir, "m1"), "timeline.md"), "utf8");
    assert.match(text, /Transcript: failed \(Whisper model/);
    assert.match(text, /Shots: 6/);
    assert.deepEqual(Object.keys(plugin).toSorted(), ["cli", "import"]);
  });
});
