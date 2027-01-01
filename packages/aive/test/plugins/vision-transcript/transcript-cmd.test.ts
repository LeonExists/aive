/**
 * `aive transcript` (source time and --timeline), `transcript search` and the pure word helpers, on the talk fixture
 * (tiny.en, 2 threads). One import, one Whisper run; the tests build on each other.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProject, writeProject } from "../../../src/core/project.ts";
import type { Clip, Transcript } from "../../../src/core/types.ts";
import { closestRun, findPhrase, piecesIn, tokens, transcriptTokens } from "../../../plugins/vision-transcript/words.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Run, type Sandbox } from "../../cli/cli-helpers.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const MODEL = path.join(ROOT, ".dev", "aive-home", "models", "whisper", "ggml-tiny.en.bin");
const base = testContext();
const hasWhisper = spawnSync(base.aive.tool("whisper-cli"), ["--help"], { stdio: "ignore" }).error === undefined;
const skip = !fs.existsSync(TALK) ? "run `node scripts/make-fixtures.mjs --talk` first" : !hasWhisper || !fs.existsSync(MODEL) ? "whisper-cli or the tiny.en model is missing (scripts/dev-setup.sh, scripts/fetch-models.mjs)" : false;

describe("word helpers (pure)", () => {
  const w = (text: string, t0: number): { w: string; t0: number; t1: number; p: number } => ({ w: text, t0, t1: t0 + 0.4, p: 1 });
  const transcript: Transcript = {
    language: "en",
    model: "tiny.en",
    words: [w("Um,", 0), w("sorry,", 0.5), w("uh,", 1), w("one", 3), w("second.", 3.5), w("OK,", 5), w("where", 5.5), w("were", 6), w("we?", 6.5)],
    segments: [{ t0: 0, t1: 4, text: " Um, sorry, uh, one second.", words: [0, 5] }, { t0: 5, t1: 7, text: "OK, where were we?", words: [5, 9] }],
  };

  test("tokens ignore case, punctuation and apostrophes", () => {
    assert.deepEqual(tokens("Don't STOP, me-now!"), ["dont", "stop", "me", "now"]);
    assert.deepEqual(tokens("  ...  "), []);
  });

  test("numbers are compared canonically: digits 0-100 and their words, % and percent", () => {
    assert.deepEqual(tokens("thirty percent"), tokens("30%"));
    assert.deepEqual(tokens("30 %"), ["30", "percent"]);
    assert.deepEqual(tokens("one second"), tokens("1 second"));
    assert.deepEqual(tokens("Twenty-one items"), ["21", "items"]);
    assert.deepEqual(tokens("one hundred and five"), ["100", "and", "5"]);
    assert.deepEqual(tokens("zero, ten and ninety nine"), ["0", "10", "and", "99"]);
    assert.deepEqual(tokens("in 2024 and 101"), ["in", "2024", "and", "101"], "other numbers stay as written");
    // in a transcript: words map back to the word index, merged numbers span both words
    const words = [w("Revenue", 0), w("is", 1), w("up", 2), w("30%", 3), w("for", 4), w("twenty", 5), w("one", 6), w("days.", 7)];
    const toks = transcriptTokens(words);
    assert.deepEqual(findPhrase(toks, tokens("thirty percent")), [{ first: 3, last: 3 }]);
    assert.deepEqual(findPhrase(toks, tokens("up 30 percent")), [{ first: 2, last: 3 }]);
    assert.deepEqual(findPhrase(toks, tokens("21 days")), [{ first: 5, last: 7 }]);
    assert.deepEqual(findPhrase(transcriptTokens([w("1", 0), w("second.", 1)]), tokens("one second")), [{ first: 0, last: 1 }]);
    assert.deepEqual(findPhrase(toks, tokens("one days")), [], "twenty one is not one");
  });

  test("findPhrase matches word sequences across punctuation and reports the word run", () => {
    const toks = transcriptTokens(transcript.words);
    assert.deepEqual(findPhrase(toks, tokens("One second")), [{ first: 3, last: 4 }]);
    assert.deepEqual(findPhrase(toks, tokens("sorry uh")), [{ first: 1, last: 2 }]);
    assert.deepEqual(findPhrase(toks, tokens("second one")), []);
    assert.deepEqual(findPhrase(toks, []), []);
  });

  test("closestRun finds the nearest phrase of the same length, or nothing when far", () => {
    const toks = transcriptTokens(transcript.words);
    const closest = base.aive.suggest.closest;
    assert.deepEqual(closestRun(toks, tokens("one secend"), closest), { first: 3, last: 4, text: "1 second" });
    assert.equal(closestRun(toks, tokens("zzzz qqqq"), closest), undefined);
  });

  test("piecesIn keeps whole segments as they are and rebuilds cut ones from their words", () => {
    assert.deepEqual(piecesIn(transcript, 0, 4.2).map((p) => p.text), ["Um, sorry, uh, one second."]);
    const cut = piecesIn(transcript, 2.9, 5.8);
    assert.deepEqual(cut.map((p) => p.text), ["one second.", "OK, where"]);
    assert.deepEqual([cut[0]!.t0, cut[1]!.t1], [3, 5.9]);
    assert.deepEqual(piecesIn(transcript, 10, 20), []);
  });
});

describe("aive transcript", { skip }, () => {
  let sb: Sandbox;
  let project: string;
  const cli = (...args: string[]): Promise<Run> => runCli(sb, args, project);
  const json = async <T>(...args: string[]): Promise<T> => {
    const run = await cli(...args, "--json");
    assert.equal(run.code, 0, run.stderr || run.stdout);
    return jsonData(run) as T;
  };
  const setClips = async (clips: Clip[]): Promise<void> => {
    const p = await readProject(project);
    (p.tracks[0] as { clips: Clip[] }).clips = clips;
    await writeProject(project, p);
  };

  interface Seg { t0: number; t1: number; text: string; words?: { w: string; t0: number; t1: number }[] }
  interface SourceData { timeSpace: string; range?: [number, number]; media: { media: string; model: string; segments: Seg[] }[] }
  interface TimelineData { timeSpace: string; version: number; clips: { clip: string; media: string; source: [number, number]; timeline: [number, number]; segments: (Seg & { source: [number, number] })[] }[] }
  interface SearchData { phrase: string; timeSpace: string; total: number; hits: { media: string; source: [number, number]; matched: string; sentence: string; sentenceRange: [number, number]; inEdit: boolean; timeline: { clip: string; from: number; to: number }[] }[]; didYouMean?: { text: string; media: string; source: [number, number] } }

  before(async () => {
    sb = await makeSandbox();
    const models = path.join(sb.home, "models", "whisper");
    fs.mkdirSync(models, { recursive: true });
    try {
      fs.symlinkSync(MODEL, path.join(models, "ggml-tiny.en.bin"));
    } catch {
      fs.copyFileSync(MODEL, path.join(models, "ggml-tiny.en.bin"));
    }
    for (const [key, value] of [["transcript.model", "tiny.en"], ["plugins.vision-transcript.threads", "2"]] as const) assert.equal((await runCli(sb, ["settings", "set", key, value])).code, 0);
    assert.equal((await runCli(sb, ["new", "p"])).code, 0);
    project = path.join(sb.work, "p");
    const imp = await cli("import", TALK, "--no-proxy");
    assert.equal(imp.code, 0, imp.stderr);
  });
  after(() => removeSandbox(sb));

  test("source time: segments one per line with [start–end] in hundredths; --range cuts; --words adds word times; the header says source time", async () => {
    const run = await cli("transcript", "m1", "--range", "1:05-1:35");
    assert.equal(run.code, 0, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    assert.match(lines[0]!, /^# m1 · talk-3m\.mp4 · transcript · source time 1:05\.0–1:35\.0 · tiny\.en, en · \d+ segments?, \d+ words$/);
    const moving = lines.find((l) => /moving on/i.test(l))!;
    assert.match(moving, /^\[1:0[56]\.\d\d–1:0[6-9]\.\d\d\] Now, moving on/);
    assert.ok(lines.some((l) => /one second/i.test(l)));
    assert.ok(!lines.some((l) => /revenue/i.test(l)), "nothing outside the range");
    const d = await json<SourceData>("transcript", "m1", "--range", "1:05-1:35", "--words");
    assert.deepEqual([d.timeSpace, d.range], ["source", [65, 95]]);
    const seg = d.media[0]!.segments.find((s) => /moving on/i.test(s.text))!;
    assert.ok(Math.abs(seg.t0 - 65.5) < 0.6, `moving-on segment starts at ${seg.t0}`);
    assert.ok(seg.words!.some((x) => /^moving/i.test(x.w)));
    const withWords = await cli("transcript", "--words", "--range", "65-68");
    assert.match(withWords.stdout, /\n {2}Now,@1:0[56]\.\d\d moving@1:0[56]\.\d\d on@/);
    const all = await json<SourceData>("transcript");
    assert.equal(all.media[0]!.segments.length > 10, true);
    assert.equal((await cli("transcript", "m1", "--range", "2:50-2:55")).stdout.includes("(nothing said in source"), true, "no speech there is said plainly");
    const none = JSON.parse((await cli("transcript", "m7", "--json")).stdout) as { error: { code: string } };
    assert.equal(none.error.code, "MEDIA_NOT_FOUND");
  });

  test("--timeline: a clip starting at source 65 placed at timeline 0 has 'moving on' near timeline 0.5, with the clip id and frame-consistent times", async () => {
    await setClips([{ id: "c1", media: "m1", in: 65, out: 95, at: 0 }, { id: "c2", media: "m1", in: 0, out: 10, at: 30 }]);
    const d = await json<TimelineData>("transcript", "--timeline", "--words");
    assert.equal(d.timeSpace, "timeline");
    assert.deepEqual(d.clips.map((c) => c.clip), ["c1", "c2"]);
    const moving = d.clips[0]!.segments.find((s) => /moving on/i.test(s.text))!;
    assert.ok(Math.abs(moving.t0 - 0.5) < 0.6, `timeline ${moving.t0}`);
    assert.ok(Math.abs(moving.t0 - (moving.source[0] - 65)) < 1 / 30 + 1e-9, "timeline time = source time - 65 (clip starts on a frame)");
    const hello = d.clips[1]!.segments[0]!;
    assert.ok(hello.t0 >= 30 && hello.t0 < 31.5 && /hello/i.test(hello.text), `c2 starts with hello at ${hello.t0}`);
    assert.ok(hello.words!.every((x) => x.t0 >= 30 && x.t1 <= 40));
    const human = await cli("transcript", "--timeline", "--range", "0-3");
    assert.match(human.stdout, /^# timeline v\d+ \(\+ unsaved edits\) · 0:40\.00 · edited result · timeline time · 0:00\.0–0:03\.0\n## c1 · v1 · timeline 0:00\.00–0:30\.00 · m1 source 1:05\.0–1:35\.0\n\[0:00\.\d\d–0:0[1-3]\.\d\d\] Now, moving on/);
    assert.doesNotMatch(human.stdout, /## c2/, "the range leaves c2 out");
    assert.match((await cli("transcript", "--timeline", "m1")).stdout, /## c2 ·/);
  });

  test("search: 'one second' finds the source range of those words and where it is in the edit, with the clip id", async () => {
    const d = await json<SearchData>("transcript", "search", "One, second");
    assert.equal(d.total, 1);
    const h = d.hits[0]!;
    assert.ok(Math.abs(h.source[0] - 72) < 1.2 && Math.abs(h.source[1] - 73.7) < 1.2, `source ${h.source}`);
    assert.match(h.matched, /^one second/i);
    assert.match(h.sentence, /one second/i);
    assert.ok(h.sentenceRange[0] < h.source[0] && h.sentenceRange[1] >= h.source[1]);
    assert.equal(h.inEdit, true);
    assert.equal(h.timeline[0]!.clip, "c1");
    assert.ok(Math.abs(h.timeline[0]!.from - (h.source[0] - 65)) < 0.1 && Math.abs(h.timeline[0]!.to - (h.source[1] - 65)) < 0.1);
    const human = await cli("transcript", "search", "one second");
    assert.match(human.stdout, /^1 hit for "one second" \(SOURCE time; timeline time where the moment is in the edit\)\n1\. m1 source 1:1\d\.\d\d–1:1\d\.\d\d · "one second[.]?" · in: ".*" \(source /);
    assert.match(human.stdout, /\n {3}in the edit: timeline 0:0[5-9]\.\d\d–0:0[7-9]\.\d\d \(clip c1\)/);
    const tl = await json<SearchData>("transcript", "search", "one second", "--timeline", "--media", "m1");
    assert.equal(tl.hits.length, 1);
    assert.equal(tl.timeSpace, "timeline", "--timeline is a timeline-time result");
    const human2 = await cli("transcript", "search", "one second", "--timeline");
    assert.match(human2.stdout, /^1 hit for "one second" \(in the edit, TIMELINE time; source time after it\)\n1\. timeline 0:0[5-9]\.\d\d–0:0[7-9]\.\d\d \(clip c1\) · m1 source 1:1\d\.\d\d–1:1\d\.\d\d · "one second/);
    assert.equal(d.timeSpace, "source");
  });

  test("search: numbers match however they are written (1 second / one second, thirty percent / 30%)", async () => {
    const words = await json<SearchData>("transcript", "search", "one second");
    assert.ok(words.total >= 1);
    for (const q of ["1 second", "1, second"]) assert.deepEqual((await json<SearchData>("transcript", "search", q)).hits.map((h) => h.source), words.hits.map((h) => h.source), q);
    const pct = await json<SearchData>("transcript", "search", "thirty percent");
    assert.ok(pct.total >= 1, "the voice said thirty percent, whisper wrote 30% (or the other way round)");
    assert.deepEqual((await json<SearchData>("transcript", "search", "30%")).hits.map((h) => h.source), pct.hits.map((h) => h.source));
    assert.ok(pct.hits[0]!.source[0] > 36 && pct.hits[0]!.source[1] < 40, `source ${pct.hits[0]!.source}`);
  });

  test("search: when the moment is cut out there is no timeline range, and --timeline keeps only what is in the edit", async () => {
    await setClips([{ id: "c1", media: "m1", in: 65, out: 70, at: 0 }]);
    const d = await json<SearchData>("transcript", "search", "one second");
    assert.deepEqual([d.hits[0]!.inEdit, d.hits[0]!.timeline], [false, []]);
    assert.match((await cli("transcript", "search", "one second")).stdout, /not in the current edit/);
    const tl = await json<SearchData>("transcript", "search", "one second", "--timeline");
    assert.deepEqual([tl.hits.length, tl.total], [0, 1]);
    assert.match((await cli("transcript", "search", "one second", "--timeline")).stdout, /None of them is in the current edit/);
  });

  test("search: no hit gives the closest phrase when there is one; usage errors are reported", async () => {
    const near = await json<SearchData>("transcript", "search", "one secend");
    assert.equal(near.hits.length, 0);
    assert.equal(near.didYouMean!.text, "one second");
    assert.ok(Math.abs(near.didYouMean!.source[0] - 72) < 1.2);
    assert.match((await cli("transcript", "search", "one secend")).stdout, /^No match for "one secend" in m1\. Did you mean "one second"\? \(m1 source 1:1/);
    const far = await json<SearchData>("transcript", "search", "zzzzzz qqqqqq");
    assert.equal(far.didYouMean, undefined);
    assert.match((await cli("transcript", "search", "zzzzzz qqqqqq")).stdout.trimEnd(), /^No match for "zzzzzz qqqqqq" in m1\.$/);
    assert.equal(JSON.parse((await cli("transcript", "search", "--json")).stdout).error.code, "USAGE");
    assert.equal(JSON.parse((await cli("transcript", "search", "!!!", "--json")).stdout).error.code, "USAGE");
  });
});
