/**
 * `aive vision find` (pictures and speech, ranked, with the cut command) and `aive vision timeline` (the edited project
 * as text) on the talk fixture (tiny.en, 2 threads). One import, one Whisper run; the tests build on each other.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderFrame } from "../../../src/compositor/frames.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import type { Clip } from "../../../src/core/types.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Run, type Sandbox } from "../../cli/cli-helpers.ts";
import { contentWords, locate, sentences, tokens, transcriptTokens } from "../../../plugins/vision-transcript/words.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const MODEL = path.join(ROOT, ".dev", "aive-home", "models", "whisper", "ggml-tiny.en.bin");
const base = testContext();
const hasWhisper = spawnSync(base.aive.tool("whisper-cli"), ["--help"], { stdio: "ignore" }).error === undefined;
const skip = !fs.existsSync(TALK) ? "run `node scripts/make-fixtures.mjs --talk` first" : !hasWhisper || !fs.existsSync(MODEL) ? "whisper-cli or the tiny.en model is missing (scripts/dev-setup.sh, scripts/fetch-models.mjs)" : false;

interface FindData {
  query: string;
  total: number;
  described: { shots: number; of: number };
  notes: string[];
  candidates: { kind: "picture" | "speech"; media: string; source: [number, number]; timeline: [number, number][]; clips: string[]; shot?: number; text: string; cut?: string | null; cuts?: string[]; matched?: [number, number]; loose?: boolean }[];
}
interface TimelineData {
  version: number;
  timeSpace: string;
  duration: number;
  text: string;
  clips: { clip: string; timeline: [number, number]; source: [number, number]; pictures: { text: string; shot?: number }[]; said: { text: string }[] | null }[];
}

describe("sentences and loose matching (pure)", () => {
  const w = (text: string, t0: number): { w: string; t0: number; t1: number; p: number } => ({ w: text, t0, t1: t0 + 0.4, p: 1 });
  const words = [w('"Um,', 0), w("sorry.", 0.5), w("Ah,", 1.5), w("one", 2), w("second.", 2.5), w("we", 3.2), w("go", 3.6), w("later", 6), w("on", 6.4)];

  test("sentences end at sentence punctuation or a silence over 1 s, not at whisper segment borders", () => {
    assert.deepEqual(sentences(words).map((s) => [s.text, s.first, s.last]), [["Um, sorry.", 0, 1], ["Ah, one second.", 2, 4], ["we go", 5, 6], ["later on", 7, 8]]);
    assert.deepEqual(sentences([]), []);
  });

  test("locate: whole words beat loose ones (phone in smartphone, phones vs phone); the span covers the matched words", () => {
    const toks = (text: string): { text: string; word: number }[] => tokens(text).map((t, i) => ({ text: t, word: i }));
    const exact = locate(["phone"], toks("a hand holding a phone"))!;
    assert.deepEqual([exact.exact, exact.contiguous, exact.first, exact.last], [true, true, 4, 4]);
    const loose = locate(["phone"], toks("holding a portrait smartphone"))!;
    assert.deepEqual([loose.exact, loose.first], [false, 3]);
    assert.equal(locate(["phones"], toks("a phone"))?.exact, false, "a plural finds the singular");
    assert.equal(locate(tokens("one second"), transcriptTokens(words.slice(2, 5)))?.contiguous, true);
    assert.deepEqual([locate(["second", "ah"], toks("Ah, one second"))!.contiguous, locate(["at"], toks("what"))], [false, null], "two letters are not a stem or a part of a word");
    assert.equal(locate(["banana"], toks("a phone")), null);
  });
});

describe("natural phrasing and partial matches (pure)", () => {
  const toks = (text: string): { text: string; word: number }[] => tokens(text).map((t, i) => ({ text: t, word: i }));

  test("stop words (English and German) are dropped from a query; a query of only stop words is kept", () => {
    assert.deepEqual(contentWords(tokens("the part where I look at my phone")), ["look", "phone"]);
    assert.deepEqual(contentWords(tokens("look at my phone")), ["look", "phone"]);
    assert.deepEqual(contentWords(tokens("der Teil wo ich auf mein Handy schaue")), ["handy", "schaue"]);
    assert.deepEqual(contentWords(tokens("the")), ["the"]);
  });

  test("locate counts the query words found; with a minimum it also accepts some of them", () => {
    const text = toks("a person looking down at a phone");
    assert.deepEqual([locate(["look", "phone"], text)?.matched, locate(["look", "phone"], text)?.exact], [2, false]);
    assert.equal(locate(["look", "banana"], text), null, "by default every word is needed");
    const some = locate(["look", "banana"], text, 1)!;
    assert.deepEqual([some.matched, some.contiguous], [1, false]);
    assert.equal(locate(["banana", "kiwi"], text, 1), null);
  });

  test("numbers in a query match digits and words in a description", () => {
    assert.ok(locate(tokens("thirty percent"), toks("revenue up 30% this year")));
    assert.ok(locate(tokens("3 steps"), toks("three steps on a whiteboard")));
  });
});

describe("aive vision find and vision timeline", { skip }, () => {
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
  const PHONE = "a person looking down at a phone with app icons on an orange background";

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
    // The phone scene (source 65-95) first, then the intro (0-10): the edit is 40 s.
    await setClips([{ id: "c1", media: "m1", in: 65, out: 95, at: 0 }, { id: "c2", media: "m1", in: 0, out: 10, at: 30 }]);
  });
  after(() => removeSandbox(sb));

  test("before anything is described, pictures cannot match and the note says how to describe them; speech already works", async () => {
    const d = await json<FindData>("vision", "find", "phone");
    assert.deepEqual(d.candidates.filter((c) => c.kind === "picture"), []);
    assert.match(d.notes.join("\n"), /No shot has a description yet.*vision subagent.*aive vision describe/);
    const human = await cli("vision", "find", "phone");
    assert.match(human.stdout, /note: No shot has a description yet/);
  });

  test("after describing shot 3: find 'phone' lists the picture first, with source range, timeline range, clip and the cut command", async () => {
    assert.equal((await cli("vision", "describe", "m1", "#3", PHONE)).code, 0);
    const d = await json<FindData>("vision", "find", "phone");
    const first = d.candidates[0]!;
    assert.deepEqual([first.kind, first.media, first.shot], ["picture", "m1", 3]);
    assert.ok(Math.abs(first.source[0] - 65) < 0.3 && Math.abs(first.source[1] - 95) < 0.3, `source ${first.source}`);
    assert.deepEqual(first.clips, ["c1"]);
    assert.ok(Math.abs(first.timeline[0]![0]) < 0.3 && Math.abs(first.timeline[0]![1] - 30) < 0.3, `timeline ${first.timeline}`);
    assert.equal(first.text, PHONE);
    assert.equal(d.described.shots, 1);
    const human = await cli("vision", "find", "phone");
    assert.match(human.stdout, /^\d+ candidates? for "phone"\./);
    assert.match(human.stdout, /\n1\. picture · shot #3 · m1 · source 1:0[45]\.\d+–1:[23]\d\.\d+ · "a person looking down at a phone/);
    assert.match(human.stdout, /\n {3}in the edit: timeline 0:0[0-9]\.\d+–0:(29|30)\.\d+ \(clip c1\)\n {3}→ aive cut delete 0:0[0-9](\.\d+)?-0:(29|30)\.\d+ --why "remove phone"/);
    assert.match(human.stdout, /Only 1 of \d+ shots are described/);
  });

  test("natural phrasing: stop words are dropped and more matched words rank first, so the phone shot comes first", async () => {
    for (const q of ["look at my phone", "the part where I look at my phone", "Der Teil, wo ich auf mein phone schaue"]) {
      const d = await json<FindData & { queryWords: string[] }>("vision", "find", q);
      const first = d.candidates[0]!;
      assert.deepEqual([first.kind, first.shot], ["picture", 3], `${q}: ${JSON.stringify(d.candidates.map((c) => [c.kind, c.shot, c.text]))}`);
    }
    assert.deepEqual((await json<FindData & { queryWords: string[] }>("vision", "find", "the part where I look at my phone")).queryWords, ["look", "phone"]);
  });

  test("numbers in a query match digits and words in speech: 'thirty percent' finds 'up 30%'", async () => {
    const d = await json<FindData>("vision", "find", "thirty percent");
    const speech = d.candidates.find((c) => c.kind === "speech")!;
    assert.ok(speech && speech.source[0] > 35 && speech.source[1] < 41, JSON.stringify(d.candidates));
    assert.ok(speech.text.includes("30%") || /thirty percent/i.test(speech.text), speech.text);
    assert.deepEqual((await json<FindData>("vision", "find", "30%")).candidates.map((c) => c.source), d.candidates.map((c) => c.source));
  });

  test("find 'second' is a speech hit (the sentence with 'one second'), with its timeline range", async () => {
    const d = await json<FindData>("vision", "find", "second");
    const speech = d.candidates.find((c) => c.kind === "speech" && /one second/i.test(c.text))!;
    assert.ok(speech, JSON.stringify(d.candidates));
    assert.deepEqual(speech.clips, ["c1"]);
    assert.ok(speech.source[0] > 68 && speech.source[1] < 76);
    assert.ok(d.candidates.every((c) => c.kind === "speech"), "no description mentions it");
  });

  test("all query words must be present; case is ignored; a phrase in order ranks first; a moment that is not in the edit says so", async () => {
    assert.equal((await json<FindData>("vision", "find", "PHONE orange")).candidates[0]!.kind, "picture");
    const partial = await json<FindData & { queryWords: string[] }>("vision", "find", "phone banana");
    assert.deepEqual(partial.queryWords, ["phone", "banana"]);
    assert.ok(partial.total >= 1 && partial.candidates.every((c) => (c as { matchedWords?: number }).matchedWords === 1), "phone alone is half of the query: listed, marked as partial");
    assert.match((await cli("vision", "find", "phone banana")).stdout, /picture[^\n]* · 1 of 2 words/);
    assert.equal((await json<FindData>("vision", "find", "banana kiwi")).total, 0);
    await setClips([{ id: "c1", media: "m1", in: 0, out: 10, at: 0 }]);
    const out = await json<FindData>("vision", "find", "phone");
    assert.deepEqual([out.candidates[0]!.timeline, out.candidates[0]!.clips], [[], []]);
    const human = await cli("vision", "find", "phone");
    assert.match(human.stdout, /not in the current edit \(cut out or never placed\): nothing to cut/);
    assert.doesNotMatch(human.stdout, /aive cut delete/);
    assert.equal(JSON.parse((await cli("vision", "find", "--json")).stdout).error.code, "USAGE");
    assert.match((await cli("vision", "find", "banana kiwi")).stdout, /^Nothing found for "banana kiwi"/);
  });

  test("vision timeline: per clip the timeline range, media and source range, the description and what is said, cut to the clip", async () => {
    await setClips([{ id: "c1", media: "m1", in: 65, out: 95, at: 0 }, { id: "c2", media: "m1", in: 0, out: 10, at: 30 }]);
    const run = await cli("vision", "timeline");
    assert.equal(run.code, 0, run.stderr);
    const text = run.stdout;
    assert.match(text, /^# timeline v\d+( \(\+ unsaved edits\))? · 0:40\.00 · timeline time\nClips: 2 · Text: ~[\d,]+ tokens\n/);
    assert.match(text, /\n## c1 · v1 · timeline 0:00\.00–0:30\.00 \(30\.00 s\) · m1 talk-3m\.mp4 source 1:05\.0–1:35\.0\n/);
    assert.match(text, /\nPicture: \[0:00\.\d\d–0:(29|30)\.\d\d\] a person looking down at a phone[^\n]*\(shot #3\)\n/);
    assert.match(text, /\nSaid:\n {2}\[0:00\.\d\d–0:0[1-3]\.\d\d\] Now, moving on/);
    assert.match(text, /one second/i);
    assert.match(text, /\n## c2 · v1 · timeline 0:30\.00–0:40\.00 \(10\.00 s\) · m1 talk-3m\.mp4 source 0:00\.0–0:10\.0\nPicture: \(not described yet\)\nSaid:\n {2}\[0:30\.\d\d–/);
    assert.match(text, /Hello, and welcome/i);
    const c1Block = text.slice(text.indexOf("## c1"), text.indexOf("## c2"));
    assert.doesNotMatch(c1Block, /welcome|revenue/i, "only what is said inside the clip");
    const d = await json<TimelineData>("vision", "timeline");
    assert.deepEqual([d.timeSpace, d.duration, d.clips.map((c) => c.clip)], ["timeline", 40, ["c1", "c2"]]);
    assert.equal(d.clips[0]!.pictures[0]!.shot, 3);
    assert.match(d.clips[0]!.said![0]!.text, /moving on/i);
    assert.deepEqual(d.clips[1]!.pictures, []);
    const part = await cli("vision", "timeline", "--range", "31-35");
    assert.match(part.stdout, /Clips: 1 in timeline 0:31\.0–0:35\.0/);
    assert.doesNotMatch(part.stdout, /## c1/);
    assert.doesNotMatch(part.stdout, /gap/, "no false gap before the first clip of the range");
    assert.equal(JSON.parse((await cli("vision", "timeline", "m1", "--json")).stdout).error.code, "USAGE");
  });

  test("vision timeline notes a gap in the picture and a muted clip", async () => {
    await setClips([{ id: "c1", media: "m1", in: 65, out: 70, at: 0 }, { id: "c2", media: "m1", in: 0, out: 5, at: 8, muted: true }]);
    const text = (await cli("vision", "timeline")).stdout;
    assert.match(text, /\(gap 0:05\.00–0:08\.00: nothing on the picture\)/);
    assert.match(text, /## c2 [^\n]*· muted\nPicture: [^\n]*\nSaid: \(muted\)/);
  });
  test("the suggested cut removes the whole phone shot: the first frame after it is the next shot, no orange frame is left", async () => {
    // Chart (30-65), phone (65-95), whiteboard (95-130) as one clip from source 30: the phone shot is timeline 35.033-65.033.
    await setClips([{ id: "c1", media: "m1", in: 30, out: 130, at: 0 }]);
    const d = await json<FindData>("vision", "find", "phone");
    const cut = d.candidates[0]!.cut!;
    assert.match(cut, /^aive cut delete 0:35\.033-1:05\.033 --why "remove phone"$/, "the frame-snapped shot range, no extra millisecond");
    assert.deepEqual(d.candidates[0]!.cuts, [cut]);
    const [, range] = /^aive cut delete (\S+) --why/.exec(cut)!;
    const run = await cli("cut", "delete", range!, "--why", "remove phone");
    assert.equal(run.code, 0, run.stderr || run.stdout);
    const v = await json<{ cuts: { n: number; frame: number; before: string; after: string }[]; sheets: { cells: { cut?: number; role?: string; clip: string }[] }[]; manualEditVersion: number | null }>("vision", "verify", "--cuts");
    assert.equal(v.cuts.length, 1);
    assert.deepEqual(v.sheets[0]!.cells.map((c) => [c.cut, c.role]), [[1, "minus"], [1, "before"], [1, "after"], [1, "plus"]], "cells link to their cut");
    const proj = await readProject(project);
    // exactly the shot's 900 frames are gone: the head ends at the shot's first frame, the tail starts at the next shot's first frame
    const [head, tail] = (proj.tracks[0] as { clips: Clip[] }).clips as [Clip, Clip];
    assert.deepEqual([head.out, tail.in, tail.out], [65.033, 95.033, 130]);
    assert.equal(Math.round((tail.in! - head.out!) * 30), 900);
    assert.equal(testContext().aive.timeline.frameCount(testContext().aive.timeline.timelineDuration(proj), 30), 2100, "3000 frames minus the shot's 900, not 2099");
    const mean = async (frame: number): Promise<number[]> => {
      const img = await renderFrame(project, proj, frame);
      const { width, height } = proj.output;
      const sum = [0, 0, 0];
      let n = 0;
      for (let y = Math.floor(height * 0.3); y < height; y += 2) for (let x = 0; x < width; x += 2) { for (let k = 0; k < 3; k++) sum[k]! += img[(y * width + x) * 4 + k]!; n++; }
      return sum.map((x) => x / n);
    };
    const orange = (m: number[]): number => m[0]! - m[2]!; // phone scene: ~196, chart and whiteboard: < 30
    const [before, after, later] = [await mean(v.cuts[0]!.frame - 1), await mean(v.cuts[0]!.frame), await mean(v.cuts[0]!.frame + 30)];
    assert.ok(orange(before) < 60, `the last frame before the cut is the chart, not the phone: ${before}`);
    assert.ok(orange(after) < 60, `the first frame after the cut is not the phone: ${after}`);
    assert.ok(Math.max(...after.map((x, k) => Math.abs(x - later[k]!))) < 15, `and it is the whiteboard, like a second later: ${after} vs ${later}`);
  });

  test("find: similar words rank below whole words, a moment of speech is its sentence, JSON carries the cut, nothing found suggests similar words", async () => {
    await setClips([{ id: "c1", media: "m1", in: 65, out: 95, at: 0 }]);
    const truth = JSON.parse(fs.readFileSync(path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json"), "utf8")) as { scenes: { n: number; description: string }[] };
    const file = path.join(sb.root, "truth.json");
    fs.writeFileSync(file, JSON.stringify(truth.scenes.map((s) => ({ shot: s.n, text: s.description }))));
    assert.equal((await cli("vision", "describe", "m1", "--from-file", file)).code, 0);
    assert.equal((await cli("vision", "describe", "m1", "#4", "a hand holding a phone near a whiteboard")).code, 0);
    const d = await json<FindData>("vision", "find", "phone");
    const pictures = d.candidates.filter((c) => c.kind === "picture");
    assert.deepEqual(pictures.map((c) => [c.shot, c.loose]), [[4, false], [3, true]], "phone (shot 4) before smartphone (shot 3)");
    assert.match(pictures[1]!.cut!, /^aive cut delete 0:00\.\d+-0:(29|30)\.\d+ --why "remove phone"$/);
    assert.equal(pictures[0]!.cut, null, "shot 4 is not in the edit");
    assert.match((await cli("vision", "find", "phone")).stdout, /picture · shot #3 · similar word/);
    const speech = (await json<FindData>("vision", "find", "sorry")).candidates.find((c) => c.kind === "speech")!;
    assert.match(speech.text, /sorry/i);
    assert.ok(!/continue|section/i.test(speech.text), "the sentence, not a whole Whisper segment");
    assert.ok(speech.source[1] - speech.source[0] < 3 && speech.matched![0] >= speech.source[0] && speech.matched![1] <= speech.source[1] + 1e-9);
    const typo = await json<FindData & { similarWords: { word: string; similar: string }[] }>("vision", "find", "phoen");
    assert.deepEqual([typo.total, typo.similarWords], [0, [{ word: "phoen", similar: "phone" }]]);
    assert.match((await cli("vision", "find", "phoen")).stdout, /note: similar words: phoen → phone/);
  });

  test("vision timeline only reads: it saves nothing and marks unsaved edits; verify saves them and says so", async () => {
    await setClips([{ id: "c1", media: "m1", in: 0, out: 10, at: 0 }, { id: "c2", media: "m1", in: 20, out: 30, at: 10 }]);
    const before = (await json<{ version: number }>("vision", "timeline")).version;
    assert.equal((await json<{ version: number }>("vision", "timeline")).version, before, "reading twice saves nothing");
    assert.match((await cli("vision", "timeline")).stdout, /^# timeline v\d+ \(\+ unsaved edits\)/);
    const v = await json<{ version: number; manualEditVersion: number | null }>("vision", "verify", "--cuts");
    assert.equal(v.manualEditVersion, before + 1);
    assert.equal(v.version, before + 1);
    assert.match((await cli("vision", "verify", "--cuts")).stdout, /^timeline v\d+ /, "nothing left to save, no note");
    const p = await readProject(project);
    (p.tracks[0] as { clips: Clip[] }).clips[0]!.out = 9;
    await writeProject(project, p);
    assert.match((await cli("vision", "verify", "--cuts")).stdout, /^note: unsaved manual edits in the project file were saved as v\d+ first\.\n/);
  });
});
