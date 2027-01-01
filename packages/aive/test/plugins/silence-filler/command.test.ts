/** `aive silence` end to end on the talk fixture: detect, cut, dry-run, fillers (synthetic transcript), import hook, loading. */
import { afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analysisDir, writeAnalysis } from "../../../src/core/analysis.ts";
import { readChangelog } from "../../../src/core/changelog.ts";
import { AiveError } from "../../../src/core/errors.ts";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import { newProject } from "../../../src/core/scaffold.ts";
import { timelineDuration } from "../../../src/core/timeline.ts";
import type { MediaInfo, Transcript } from "../../../src/core/types.ts";
import { listVersions, saveVersion } from "../../../src/core/versions.ts";
import { loadPlugins } from "../../../src/plugins/host.ts";
import plugin, { importHook, silenceCommand } from "../../../plugins/silence-filler/index.ts";
import { jsonData, makeSandbox, removeSandbox, runCli } from "../../cli/cli-helpers.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const haveTalk = fs.existsSync(TALK) && fs.existsSync(TRUTH);
const skip = haveTalk ? false : "run `node scripts/make-fixtures.mjs --talk` first";

interface Cut {
  t0: number;
  t1: number;
  kind: "silence" | "filler";
  media: string;
  source: [number, number];
  text?: string;
}
interface Data {
  cuts: Cut[];
  count: number;
  silences: number;
  fillers: number;
  seconds: number;
  timelineSeconds: { before: number; after: number };
  version?: number;
  changed?: boolean;
  summary?: string;
  noTranscript?: string[];
  dryRun?: boolean;
  tracks: { cut: string[]; also: { track: string; kind: string; affected: number }[]; untouched: string[] };
  skipped?: { kind: string; clips: string[] }[];
  noFillerList?: { media: string; language: string }[];
}

let info: MediaInfo;
let root: string;
let dir: string;
const ctx = (): PluginContext => testContext({ projectDir: dir });
const run = (...args: string[]): Promise<{ data: Data; text: string }> => silenceCommand.run(args, ctx()) as Promise<{ data: Data; text: string }>;
const truth = haveTalk
  ? (JSON.parse(fs.readFileSync(TRUTH, "utf8")) as { silences: { t0: number; t1: number }[]; fillers: { word: string; approxT: number }[] })
  : { silences: [], fillers: [] };

before(async () => {
  if (haveTalk) info = await testContext().aive.media.probe(TALK);
});

beforeEach(async () => {
  if (!haveTalk) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-silence-"));
  dir = await newProject(root, "p");
  const p = await readProject(dir);
  p.media["m1"] = { path: TALK, info };
  p.tracks = [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 0, out: info.duration, at: 0 }] }];
  await writeProject(dir, p);
  await saveVersion(dir, { message: "Add the talk", source: "auto" });
});
afterEach(() => {
  if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
});

/** A transcript with "Um," and "uh." at the fixture's filler positions (no Whisper needed). */
async function writeTranscript(): Promise<void> {
  const words = truth.fillers.map((f) => ({ w: f.word === "um" ? "Um," : "uh.", t0: f.approxT - 0.05, t1: f.approxT + 0.05, p: 0.9 }));
  const [um, uh] = words as [(typeof words)[number], (typeof words)[number]];
  const all = [{ w: "Hello", t0: 0.5, t1: 0.9, p: 0.9 }, um, { w: "sorry", t0: 70.4, t1: 70.8, p: 0.9 }, uh, { w: "one", t0: 72.4, t1: 72.8, p: 0.9 }];
  const transcript: Transcript = { language: "en", model: "test", words: all, segments: [] };
  await writeAnalysis(dir, "m1", "transcript", transcript, { fingerprint: info.fingerprint, params: { model: "test" }, producer: "test" });
}

/** True when some cut of `data` covers the source time `t` (the project plays the whole source at the same time). */
const covers = (data: Data, t: number, kind?: Cut["kind"]): boolean => data.cuts.some((c) => c.t0 <= t && t <= c.t1 && (kind === undefined || c.kind === kind));

describe("aive silence detect", { skip }, () => {
  test("lists the known pauses, one per line, with totals; changes nothing", async () => {
    const before = await listVersions(dir);
    const { data, text } = await run("detect");
    assert.ok(data.count >= 3, text);
    for (const s of truth.silences.filter((x) => x.t1 - x.t0 >= 1.0)) {
      assert.ok(covers(data, (s.t0 + s.t1) / 2, "silence"), `no cut at the middle of ${JSON.stringify(s)}`);
    }
    // padded: each cut is 0.3 s shorter than its pause (±1 frame per edge)
    for (const c of data.cuts) {
      const len = c.source[1] - c.source[0];
      assert.ok(Math.abs(c.t1 - c.t0 - (len - 0.3)) < 0.08, `${JSON.stringify(c)}`);
    }
    assert.equal(data.silences, data.count);
    assert.equal(data.fillers, 0);
    const sum = data.cuts.reduce((s, c) => s + (c.t1 - c.t0), 0);
    assert.ok(Math.abs(data.seconds - sum) < 1e-3);
    assert.ok(Math.abs(data.timelineSeconds.before - data.timelineSeconds.after - data.seconds) < 0.01, `${data.timelineSeconds.before} ${data.timelineSeconds.after} ${data.seconds}`);
    const lines = text.split("\n");
    assert.match(lines[0]!, /^\d+:\d\d\.\d{3}–\d+:\d\d\.\d{3} +\d+\.\d s +silence/);
    assert.equal(lines.filter((l) => / silence/.test(l) && /^\d+:\d\d\.\d{3}–/.test(l)).length, data.count);
    assert.match(text, new RegExp(`Found ${data.count === 1 ? "1 pause" : `${data.count} pauses`} \\(\\d+\\.\\d s\\); timeline 3:00\\.000 -> `));
    assert.equal((await listVersions(dir)).length, before.length);
  });

  test("--min and --noise change what is found; bad values and unknown options are usage errors", async () => {
    const all = await run("detect");
    const strict = await run("detect", "--min", "2.5");
    assert.ok(strict.data.count < all.data.count && strict.data.cuts.every((c) => c.source[1] - c.source[0] >= 2.5));
    await assert.rejects(run("detect", "--min", "0.05"), (e) => e instanceof AiveError && e.code === "USAGE" && e.hint.length > 0);
    await assert.rejects(run("detect", "--noise", "loud"), (e) => e instanceof AiveError && e.code === "USAGE");
    await assert.rejects(run("detect", "--only", "silences"), (e) => e instanceof AiveError && /Did you mean `silence`/.test(e.message));
    await assert.rejects(run("detect", "--why", "x"), (e) => e instanceof AiveError && e.code === "USAGE");
    await assert.rejects(run("detect", "--bogus"), (e) => e instanceof AiveError && e.code === "USAGE");
  });

  test("--fillers without a transcript explains what to run and still lists the pauses", async () => {
    const { data, text } = await run("detect", "--fillers");
    assert.deepEqual(data.noTranscript, ["m1"]);
    assert.match(text, /no transcript for m1/);
    assert.match(text, /aive transcript/);
    assert.match(text, /aive vision index/);
    assert.ok(data.silences >= 3 && data.fillers === 0);
  });

  test("--fillers with a transcript lists the words; --only filters", async () => {
    await writeTranscript();
    const both = await run("detect", "--fillers");
    assert.equal(both.data.noTranscript, undefined);
    for (const f of truth.fillers) assert.ok(covers(both.data, f.approxT), `${f.word} at ${f.approxT}`);
    assert.ok(both.data.cuts.some((c) => c.kind === "filler" || c.text?.includes("Um,")));
    const fillers = await run("detect", "--only", "fillers");
    assert.deepEqual(fillers.data.cuts.map((c) => [c.kind, c.text]), [["filler", '"Um,"'], ["filler", '"uh."']]);
    assert.ok(Math.abs(fillers.data.cuts[0]!.t1 - fillers.data.cuts[0]!.t0 - 0.2) < 0.07, "the word plus fillerPad on both sides");
    const silences = await run("detect", "--only", "silence");
    assert.equal(silences.data.fillers, 0);
    assert.ok(silences.data.cuts.every((c) => c.kind === "silence"));
    assert.match(silences.text, /…".*" ▸ ".*"…/, "words around a pause from the transcript");
    await assert.rejects(run("detect", "--only", "silence", "--fillers"), (e) => e instanceof AiveError && e.code === "USAGE");
  });
});

describe("aive silence cut", { skip }, () => {
  test("removes the pauses as one version, shortens the timeline by the listed total, logs what and why", async () => {
    const listed = await run("detect");
    const versionsBefore = await listVersions(dir);
    const res = await run("cut", "--why", "tighten the talk");
    const project = await readProject(dir);
    const after = timelineDuration(project);
    assert.ok(Math.abs(info.duration - after - listed.data.seconds) < 0.1, `${info.duration} - ${after} vs ${listed.data.seconds}`);
    assert.equal(res.data.count, listed.data.count);
    assert.deepEqual(res.data.timelineSeconds, { before: info.duration, after });

    const versions = await listVersions(dir);
    assert.equal(versions.length, versionsBefore.length + 1);
    const last = versions.at(-1)!;
    assert.deepEqual([last.source, last.why], ["cli", "tighten the talk"]);
    assert.match(last.message, new RegExp(`^Removed ${listed.data.count} pauses \\(\\d+\\.\\d s\\) on v1$`));
    const entry = (await readChangelog(dir)).at(-1)!;
    assert.deepEqual([entry.version, entry.what, entry.why], [last.n, last.message, "tighten the talk"]);
    assert.equal(res.data.version, last.n);
    assert.match(res.text, new RegExp(`^v${last.n}: Removed `));

    // The picture and sound of the one clip stay linked: clips cover the timeline without gaps or overlaps.
    const clips = (project.tracks[0] as { clips: { at: number; in?: number; out?: number }[] }).clips;
    assert.ok(clips.length > listed.data.count);
    let t = 0;
    for (const c of clips) {
      assert.ok(Math.abs(c.at - t) < 1e-6, "ripple closed every gap");
      t += (c.out ?? 0) - (c.in ?? 0);
    }
    // A second run finds nothing left to cut at this threshold after padding (pauses keep 0.3 s, below --min).
    const again = await run("cut", "--why", "again");
    assert.equal(again.data.count, 0);
    assert.match(again.text, /Nothing to cut/);
    assert.equal((await listVersions(dir)).length, versions.length, "no empty version");
  });

  test("--dry-run prints what would go and changes nothing; it needs no --why", async () => {
    const project = fs.readFileSync(path.join(dir, "project.aive.json"), "utf8");
    const versions = await listVersions(dir);
    const { data, text } = await run("cut", "--dry-run");
    assert.equal(data.dryRun, true);
    assert.ok(data.count >= 3);
    assert.match(text, /Would remove \d+ pauses/);
    assert.equal(fs.readFileSync(path.join(dir, "project.aive.json"), "utf8"), project);
    assert.equal((await listVersions(dir)).length, versions.length);
  });

  test("a real cut needs --why", async () => {
    await assert.rejects(run("cut"), (e) => e instanceof AiveError && e.code === "USAGE" && /--why/.test(e.message) && e.hint.length > 0);
  });

  test("a valid unsaved manual edit is saved as its own version first; an invalid one stops the cut", async () => {
    const p = await readProject(dir);
    (p.tracks[0] as { clips: { volume?: number }[] }).clips[0]!.volume = 0.9;
    await writeProject(dir, p);
    const before = await listVersions(dir);
    await run("cut", "--why", "tighten");
    const versions = await listVersions(dir);
    assert.equal(versions.length, before.length + 2);
    assert.equal(versions.at(-2)!.source, "auto");
    assert.equal(versions.at(-1)!.source, "cli");

    const q = await readProject(dir);
    (q.tracks[0] as { clips: { out?: number }[] }).clips[0]!.out = -5;
    await writeProject(dir, q);
    await assert.rejects(run("cut", "--why", "x"), (e) => e instanceof AiveError && e.code === "VALIDATION_FAILED");
    assert.equal((await listVersions(dir)).length, versions.length);
  });

  test("with fillers from a transcript the um and uh at their positions are removed too", async () => {
    await writeTranscript();
    const listed = await run("detect", "--fillers");
    const res = await run("cut", "--fillers", "--why", "no ums");
    assert.equal(res.data.count, listed.data.count);
    assert.match(res.data.summary!, /^Removed \d+ pauses? \(\d+\.\d s\)( and \d+ filler words? \([^)]+\))? on v1$/);
    for (const f of truth.fillers) assert.ok(covers(res.data, f.approxT), `${f.word} at ${f.approxT} was cut`);
    const after = timelineDuration(await readProject(dir));
    assert.ok(Math.abs(info.duration - after - res.data.seconds) < 0.1);
    assert.equal((await listVersions(dir)).at(-1)!.why, "no ums");

    // Fillers only: exactly the two words (0.2 s each), summary names them.
    const second = await run("cut", "--only", "fillers", "--why", "only fillers");
    assert.equal(second.data.count, 0, "the words are already gone");
  });

  test("fillers only on a fresh project: one version, summary names the filler words", async () => {
    await writeTranscript();
    const res = await run("cut", "--only", "fillers", "--why", "no ums");
    assert.equal(res.data.count, 2);
    assert.equal(res.data.summary, `Removed 2 filler words (${(res.data.seconds).toFixed(1)} s) on v1`);
    assert.ok(Math.abs(res.data.seconds - 0.4) < 0.1);
    assert.ok(Math.abs(info.duration - timelineDuration(await readProject(dir)) - 0.4) < 0.1);
  });
});

/** Writes a transcript of `words` (from, to) in `language` for m1. */
async function writeWords(language: string, words: [string, number, number][]): Promise<void> {
  const transcript: Transcript = { language, model: "test", words: words.map(([w, t0, t1]) => ({ w, t0, t1, p: 0.9 })), segments: [] };
  await writeAnalysis(dir, "m1", "transcript", transcript, { fingerprint: info.fingerprint, params: { model: "test" }, producer: "test" });
}

/** Edits the project file and saves it as a version (so it is not an unsaved manual edit). */
async function editProject(edit: (p: Awaited<ReturnType<typeof readProject>>) => void): Promise<void> {
  const p = await readProject(dir);
  edit(p);
  await writeProject(dir, p);
  await saveVersion(dir, { message: "Set up the test project", source: "auto" });
}

describe("which tracks change", { skip }, () => {
  const layers = (p: Awaited<ReturnType<typeof readProject>>): void => {
    p.media["m2"] = { path: "broll.mp4", info: { duration: 180, hasVideo: true, hasAudio: false, fingerprint: "b" } };
    p.media["m3"] = { path: "music.mp3", info: { duration: 180, hasVideo: false, hasAudio: true, fingerprint: "mu" } };
    p.tracks = [
      p.tracks[0]!,
      { id: "v2", kind: "video", clips: [0, 60, 120].map((at, i) => ({ id: `b${i + 1}`, media: "m2", in: 0, out: 60, at })) },
      { id: "a1", kind: "audio", clips: [{ id: "mus", media: "m3", in: 0, out: 180, at: 0 }] },
      { id: "g1", kind: "graphics", items: [{ plugin: "test", id: "t1", at: 10, dur: 3 }, { plugin: "test", id: "t2", at: 100, dur: 5 }] },
    ];
  };

  test("default scope: every video track and the graphics shift, music is not touched and not searched", async () => {
    await editProject(layers);
    const { data, text } = await run("detect");
    assert.deepEqual(data.tracks, { cut: ["v1"], also: [{ track: "v2", kind: "video", affected: 3 }, { track: "g1", kind: "graphics", affected: 2 }], untouched: ["a1"] });
    assert.match(text, /^Tracks: cuts and ripples v1; also shortens v2 \(3 clips affected\); g1 items shift \(2\); leaves a1 untouched\.$/m);
    assert.ok(data.cuts.every((c) => c.media === "m1"), "the music's own pauses are not cut out of the talk");

    const res = await run("cut", "--why", "tighten");
    assert.match(res.data.summary!, / on v1, v2, g1$/);
    const p = await readProject(dir);
    const v1end = timelineDuration({ ...p, tracks: [p.tracks[0]!] });
    const v2end = timelineDuration({ ...p, tracks: [p.tracks[1]!] });
    assert.ok(Math.abs(v1end - v2end) < 0.01 && v1end < 60, `B-roll follows the talk: ${v1end} ${v2end}`);
    assert.deepEqual((p.tracks[2] as { clips: unknown[] }).clips, [{ id: "mus", media: "m3", in: 0, out: 180, at: 0 }], "music untouched");
    const items = (p.tracks[3] as { items: { id: string; at: number }[] }).items;
    assert.ok(!items.some((i) => i.id === "t1"), "the title inside a removed pause is gone");
    assert.ok(items.find((i) => i.id === "t2")!.at < 100 - 50, "graphics moved with the ripple");
    assert.ok(res.data.timelineSeconds.after === timelineDuration(p), "the predicted duration is the real one");
  });

  test("--tracks limits the edit; --no-ripple leaves gaps", async () => {
    await editProject(layers);
    const only = await run("detect", "--tracks", "v1");
    assert.deepEqual(only.data.tracks, { cut: ["v1"], also: [], untouched: ["v2", "a1"] });
    assert.match(only.text, /leaves v2, a1 untouched/);
    await assert.rejects(run("detect", "--tracks", "v9"), (e) => e instanceof AiveError && e.code === "TRACK_NOT_FOUND");
    const res = await run("cut", "--tracks", "v1", "--no-ripple", "--why", "gaps");
    assert.match(res.data.summary!, / on v1 \(no ripple\)$/);
    const clips = ((await readProject(dir)).tracks[0] as { clips: { at: number; in?: number; out?: number }[] }).clips;
    assert.ok(clips[1]!.at > (clips[0]!.out ?? 0) - (clips[0]!.in ?? 0) + 0.1, "a gap stays where the pause was");
  });
});

describe("what is skipped, kept or explained", { skip }, () => {
  test("pauses in muted clips (or with volume 0) are reported, and all-muted means nothing to cut", async () => {
    await editProject((p) => {
      (p.tracks[0] as { clips: { muted?: boolean }[] }).clips[0]!.muted = true;
    });
    const versions = (await listVersions(dir)).length;
    const res = await run("cut", "--why", "try");
    assert.equal(res.data.count, 0);
    assert.ok(res.data.skipped && res.data.skipped.length >= 3);
    assert.match(res.text, /^Nothing to cut: /m);
    assert.match(res.text, /Skipped \d+ pauses in muted clips c1 \(muted or volume 0/);
    assert.equal((await listVersions(dir)).length, versions, "no version");

    await editProject((p) => {
      const c = (p.tracks[0] as { clips: { muted?: boolean; volume?: number }[] }).clips[0]!;
      delete c.muted;
      c.volume = 0;
    });
    assert.match((await run("detect")).text, /Skipped \d+ pauses in muted clips c1/);
  });

  test("a pad of at least half of --min that leaves nothing is explained", async () => {
    await editProject((p) => {
      p.tracks[0] = { id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 66, out: 70, at: 0 }] };
    });
    const { data, text } = await run("detect", "--pad", "0.9");
    assert.equal(data.count, 0);
    assert.match(text, /Nothing to cut: none of the \d+ pauses is left to cut/);
    assert.match(text, /--pad 0\.9 keeps 1\.8 s of every pause, at least half of --min 0\.7 s/);
    assert.equal((await run("detect")).data.count, 1, "with the default pad the pause in the window is cut");
  });

  test("--keep protects timeline ranges; detect with the same options predicts cut", async () => {
    const all = await run("detect");
    const longest = all.data.cuts.toSorted((a, b) => b.t1 - b.t0 - (a.t1 - a.t0))[0]!;
    const keep = `${(longest.t0 + 1).toFixed(3)}-${(longest.t0 + 1.5).toFixed(3)}`;
    const kept = await run("detect", "--keep", keep);
    assert.equal(kept.data.count, all.data.count + 1, "the long pause is split around the kept range");
    assert.ok(kept.data.cuts.every((c) => c.t1 <= longest.t0 + 1 + 0.04 || c.t0 >= longest.t0 + 1.5 - 0.04 || c.t1 < longest.t0 || c.t0 > longest.t1));
    assert.ok(Math.abs(all.data.seconds - kept.data.seconds - 0.5) < 0.1);
    assert.match(kept.text, /--keep protected 1 cut/);
    await assert.rejects(run("detect", "--keep", "5"), (e) => e instanceof AiveError);

    const predicted = await run("detect", "--pad", "0.3", "--keep", keep);
    const done = await run("cut", "--pad", "0.3", "--keep", keep, "--why", "keep the pause");
    assert.deepEqual([done.data.count, done.data.seconds, done.data.timelineSeconds], [predicted.data.count, predicted.data.seconds, predicted.data.timelineSeconds]);
  });
});

describe("filler words by transcript language", { skip }, () => {
  test("German: only the äh of 'er sagt äh ja' goes; the neighbours are never touched", async () => {
    await writeWords("de", [["er", 10, 10.2], ["sagt", 10.3, 10.6], ["äh", 10.6, 10.9], ["ja", 10.9, 11.3]]);
    const { data } = await run("detect", "--only", "fillers");
    assert.equal(data.count, 1);
    const [c] = data.cuts;
    assert.equal(c!.text, '"äh"');
    assert.ok(Math.abs(c!.t0 - 10.6) < 0.04 && Math.abs(c!.t1 - 10.9) < 0.04, "contiguous words: cut is exactly the äh");
  });

  test("English 'er' is a word, not a filler", async () => {
    await writeWords("en", [["he", 10, 10.2], ["er", 10.3, 10.5], ["um", 11, 11.2], ["said", 12, 12.3]]);
    const { data } = await run("detect", "--only", "fillers");
    assert.deepEqual(data.cuts.map((c) => c.text), ['"um"']);
  });

  test("fillers that are only outside the edit are reported as such, not as missing", async () => {
    await editProject((pr) => {
      pr.tracks[0] = { id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 66, out: 70, at: 0 }] };
    });
    await writeWords("en", [["so", 10, 10.2], ["ah", 10.3, 10.5], ["um", 11, 11.2], ["well", 12, 12.3]]);
    const { data, text } = await run("detect", "--only", "fillers");
    assert.equal(data.count, 0);
    assert.match(text, /Nothing to cut: none in the edit \(2 in the source, not in the edit\)/);
    assert.doesNotMatch(text, /no filler words in the transcript/);
    await writeWords("en", [["so", 10, 10.2]]);
    assert.match((await run("detect", "--only", "fillers")).text, /no filler words in the transcript/);
  });

  test("English 'ah' is a filler", async () => {
    await writeWords("en", [["oh", 10, 10.2], ["ah", 10.5, 10.7], ["well", 11, 11.3]]);
    assert.deepEqual((await run("detect", "--only", "fillers")).data.cuts.map((c) => c.text), ['"ah"']);
  });

  test("a language without a built-in list says so; a setting overrides the list", async () => {
    await writeWords("fr", [["euh", 10, 10.3], ["bon", 11, 11.3]]);
    const none = await run("detect", "--only", "fillers");
    assert.equal(none.data.count, 0);
    assert.deepEqual(none.data.noFillerList, [{ media: "m1", language: "fr" }]);
    assert.match(none.text, /no filler list for language "fr"/);
    assert.match(none.text, /plugins\.silence-filler\.fillers/);
    assert.doesNotMatch(none.text, /no filler words in the transcript/);
    const custom = testContext({ projectDir: dir, settings: { "plugins.silence-filler.fillers": ["euh"] } });
    const res = (await silenceCommand.run(["detect", "--only", "fillers"], custom)) as { data: Data };
    assert.deepEqual(res.data.cuts.map((c) => c.text), ['"euh"']);
  });
});

describe("aive silence help and loading", () => {
  test("help and unknown subcommands", async () => {
    const c = testContext();
    const help = await silenceCommand.run(["help"], c);
    assert.match(help.text, /aive silence detect/);
    assert.equal((await silenceCommand.run([], c)).text, help.text);
    await assert.rejects(silenceCommand.run(["cutt"], c), (e) => e instanceof AiveError && e.code === "UNKNOWN_SUBCOMMAND" && /Did you mean `cut`/.test(e.message) && e.hint.length > 0);
  });

  test("commands need a project", async () => {
    await assert.rejects(silenceCommand.run(["detect"], testContext()), (e) => e instanceof AiveError && e.code === "PROJECT_NOT_FOUND");
  });

  test("exports exactly the hooks the manifest declares and the plugin loads enabled", async () => {
    const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../../plugins/silence-filler/aive-plugin.json", import.meta.url)), "utf8")) as { hooks: string[] };
    assert.deepEqual(manifest.hooks.toSorted(), Object.keys(plugin).toSorted());
    const host = await loadPlugins({ enabled: ["silence-filler"] });
    const status = host.get("silence-filler");
    assert.equal(status?.state, "enabled", JSON.stringify(status));
    assert.ok(host.skills().some((k) => k.plugin === "silence-filler" && fs.existsSync(path.join(k.dir, "SKILL.md"))));
    const keys = host.settingDefs().map((d) => d.key).filter((k) => k.startsWith("plugins.silence-filler."));
    assert.deepEqual(keys.toSorted(), ["plugins.silence-filler.fillerPad", "plugins.silence-filler.fillers", "plugins.silence-filler.minSilence", "plugins.silence-filler.noiseDb", "plugins.silence-filler.pad"]);
    assert.ok(host.commands().some((c) => c.name === "silence"));
    assert.ok(host.importHooks().some((h) => h.plugin === "silence-filler"));
  });
});

describe("import hook", { skip }, () => {
  test("caches the silences at import and never fails it", async () => {
    const c = ctx();
    const media = { id: "m1", file: TALK, reused: false, projectDir: dir, ref: { path: TALK, info } };
    await importHook(media, c);
    const file = path.join(analysisDir(dir, "m1"), "silences.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { meta: { params: unknown; producer: string }; data: unknown[] };
    assert.deepEqual(stored.meta.params, { noiseDb: -35, minSilence: 0.2 }, "cached at the detection floor");
    assert.ok(stored.data.length >= 3);
    // A file that cannot be decoded is a warning, not an error.
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    await importHook({ ...media, file: path.join(root, "gone.mp4") }, c);
    assert.equal(fs.existsSync(file), false);
    // No audio: nothing to do.
    await importHook({ ...media, ref: { path: TALK, info: { ...info, hasAudio: false } } }, c);
  });

  test("through the CLI: import caches silences, then detect runs without decoding again", async () => {
    const sb = await makeSandbox();
    try {
      fs.writeFileSync(path.join(sb.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["cut", "silence-filler"] } }));
      assert.equal((await runCli(sb, ["new", "p"])).code, 0);
      const project = path.join(sb.work, "p");
      const imp = await runCli(sb, ["import", TALK, "--no-proxy"], project);
      assert.equal(imp.code, 0, imp.stderr);
      assert.ok(fs.existsSync(path.join(project, ".aive", "vision", "m1", "silences.json")), "cached by the import hook");
      assert.equal((await runCli(sb, ["cut", "rough", "m1", "0-180", "--why", "whole talk"], project)).code, 0);
      const det = await runCli(sb, ["silence", "detect", "--json"], project);
      assert.equal(det.code, 0, det.stderr);
      const data = jsonData(det) as Data;
      assert.ok(data.count >= 3);
      const cut = await runCli(sb, ["silence", "cut", "--why", "tighten", "--json"], project);
      assert.equal(cut.code, 0, cut.stderr);
      assert.equal((jsonData(cut) as Data).count, data.count);
      const undo = await runCli(sb, ["undo"], project);
      assert.equal(undo.code, 0, undo.stderr);
      const back = timelineDuration(await readProject(project));
      assert.ok(Math.abs(back - 180) < 0.05, `undo restores the timeline, got ${back}`);
    } finally {
      await removeSandbox(sb);
    }
  });
});
