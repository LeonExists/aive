/** silence-filler detection: findFillers, toTimelineCuts (pure), silencedetect parsing, and real detection on the talk fixture. */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Clip, Project, Track, Transcript } from "../../../src/core/types.ts";
import { applyKeep, BUILTIN_FILLERS, detectSilences, findFillers, fillerWordsFor, parseSilenceLines, planTimelineCuts, toTimelineCuts, wordsAround, type MediaRanges } from "../../../plugins/silence-filler/detect.ts";
import { makeTempDir } from "../../helpers/media.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const haveTalk = fs.existsSync(TALK) && fs.existsSync(TRUTH);

const ctx = testContext();
const FRAME = 1 / 30;
const near = (actual: number, expected: number, tol = 1e-6, msg?: string): void => assert.ok(Math.abs(actual - expected) <= tol, `${msg ?? ""} expected ${expected}, got ${actual}`);

/** A 30 fps project with two media (m1 with audio, m2 silent video) and the given tracks. */
function project(tracks: Track[]): Project {
  return {
    aive: "1.0",
    output: { width: 640, height: 360, fps: 30 },
    media: {
      m1: { path: "a.mp4", info: { duration: 100, hasVideo: true, hasAudio: true, fingerprint: "f1" } },
      m2: { path: "b.mp4", info: { duration: 100, hasVideo: true, hasAudio: false, fingerprint: "f2" } },
    },
    tracks,
  };
}
const clip = (id: string, at: number, inT: number, out: number, extra: Partial<Clip> = {}): Clip => ({ id, media: "m1", at, in: inT, out, ...extra });
const one = (t0: number, t1: number, text?: string) => ({ t0, t1, ...(text === undefined ? {} : { text }) });
const sil = (...ranges: [number, number][]): MediaRanges => ({ mediaId: "m1", kind: "silence", ranges: ranges.map(([a, b]) => one(a, b)) });
const fil = (...ranges: [number, number, string?][]): MediaRanges => ({ mediaId: "m1", kind: "filler", ranges: ranges.map(([a, b, t]) => one(a, b, t)) });

const word = (w: string, t0: number, t1: number) => ({ w, t0, t1, p: 0.9 });
const transcript = (words: ReturnType<typeof word>[]): Transcript => ({ language: "en", model: "base", words, segments: [] });

describe("findFillers", () => {
  test("matches whole words, ignoring case and punctuation", () => {
    const t = transcript([word("So,", 0, 0.3), word("Um,", 0.4, 0.6), word("the", 0.7, 0.8), word("umbrella", 0.8, 1.2), word("uh.", 1.3, 1.5), word("so", 1.6, 1.9), word("UH", 2, 2.2), word("a-ha", 3, 3.2)]);
    assert.deepEqual(findFillers(t, ["um", "uh"]).map((f) => [f.t0, f.t1, f.text]), [[0.4, 0.6, "Um,"], [1.3, 1.5, "uh."], [2, 2.2, "UH"]]);
  });

  test("adjacent fillers merge into one range, separated ones do not", () => {
    const t = transcript([word("um", 1, 1.2), word("uh,", 1.25, 1.5), word("er", 1.55, 1.7), word("well", 1.8, 2), word("hmm", 2.1, 2.4)]);
    assert.deepEqual(findFillers(t, ["um", "uh", "er", "hmm"]).map((f) => [f.t0, f.t1, f.text, f.words]), [[1, 1.7, "um uh, er", 3], [2.1, 2.4, "hmm", 1]]);
  });

  test("German fillers and filler entries with punctuation or capitals", () => {
    const t = transcript([word("Äh", 0, 0.2), word("ähm,", 0.3, 0.6), word("gut", 0.7, 1)]);
    assert.deepEqual(findFillers(t, ["äh", "Ähm!"]).map((r) => r.text), ["Äh ähm,"]);
  });

  test("no transcript words or no fillers: nothing", () => {
    assert.deepEqual(findFillers(transcript([]), ["um"]), []);
    assert.deepEqual(findFillers(transcript([word("um", 0, 1)]), []), []);
  });
});

describe("wordsAround", () => {
  test("words before and after a range, with markers at the ends", () => {
    const t = transcript([word("well", 0, 0.5), word("and", 1, 1.2), word("that's", 1.2, 1.5), word("it", 1.5, 1.8), word("so", 4, 4.2), word("next", 4.2, 4.5)]);
    assert.equal(wordsAround(t, 1.8, 4), `…"and that's it" ▸ "so next"…`);
    assert.equal(wordsAround(t, 0, 0.6, 2), `…(start) ▸ "and that's"…`);
    assert.equal(wordsAround(t, 4.5, 6), `…"it so next" ▸ (end)…`);
  });
});

describe("parseSilenceLines", () => {
  test("pairs start and end, subtracts the container origin, clamps, runs an open silence to the end", () => {
    const lines = [
      "[silencedetect @ 0x1] silence_start: -0.00002",
      "[silencedetect @ 0x1] silence_end: 1.5 | silence_duration: 1.5",
      "[silencedetect @ 0x1] silence_start: 10.0043",
      "[silencedetect @ 0x1] silence_end: 12.25 | silence_duration: 2.2457",
      "[silencedetect @ 0x1] silence_start: 98.5",
    ];
    assert.deepEqual(parseSilenceLines(lines, 0, 100), [{ t0: 0, t1: 1.5 }, { t0: 10.004, t1: 12.25 }, { t0: 98.5, t1: 100 }]);
    assert.deepEqual(parseSilenceLines(lines, 0.5, 100), [{ t0: 0, t1: 1 }, { t0: 9.504, t1: 11.75 }, { t0: 98, t1: 100 }]);
    assert.deepEqual(parseSilenceLines(["silence_end: 2 | silence_duration: 2"], 0, 100), [{ t0: 0, t1: 2 }], "audio that starts silent");
  });
});

describe("toTimelineCuts", () => {
  const whole = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100)] }]);

  test("silences shrink by pad on both sides; fillers grow by fillerPad", () => {
    const cuts = toTimelineCuts(ctx, whole, [sil([10, 12]), fil([20, 20.3, '"um"'])], { pad: 0.2, fillerPad: 0.1 });
    assert.equal(cuts.length, 2);
    near(cuts[0]!.t0, 10.2, 1e-3);
    near(cuts[0]!.t1, 11.8, 1e-3);
    assert.deepEqual([cuts[0]!.kind, cuts[0]!.media, cuts[0]!.source], ["silence", "m1", [10, 12]]);
    near(cuts[1]!.t0, 19.9, 1e-3);
    near(cuts[1]!.t1, 20.4, 1e-3);
    assert.deepEqual([cuts[1]!.kind, cuts[1]!.text, cuts[1]!.source], ["filler", '"um"', [20, 20.3]]);
  });

  test("fillerPad defaults to 0.05; a filler at the very start does not go negative", () => {
    const [c] = toTimelineCuts(ctx, whole, [fil([0.02, 0.3])], { pad: 0.15 });
    near(c!.t0, 0, 1e-3);
    near(c!.t1, 0.35, FRAME / 2 + 1e-6);
  });

  test("silences under minSilence are ignored; results under 2 frames are dropped", () => {
    assert.deepEqual(toTimelineCuts(ctx, whole, [sil([10, 10.6], [30, 31])], { pad: 0, minSilence: 0.8 }).map((c) => c.source), [[30, 31]]);
    const cuts = toTimelineCuts(ctx, whole, [sil([10, 10.5], [20, 20.5])], { pad: 0.24 }); // 0.02 s left each
    assert.deepEqual(cuts, []);
    assert.equal(toTimelineCuts(ctx, whole, [sil([10, 10.5])], { pad: 0.2 }).length, 1, "0.1 s = 3 frames stays");
    assert.equal(toTimelineCuts(ctx, whole, [sil([10, 10.5])], { pad: 0 }).length, 1);
    assert.equal(toTimelineCuts(ctx, whole, [sil([10, 10 + FRAME * 0.9])], { pad: 0 }).length, 0, "under 2 frames");
  });

  test("a range is clipped to the clip's source in/out and lands on the clip edges", () => {
    const p = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 5, 15)] }]);
    const [c] = toTimelineCuts(ctx, p, [sil([3, 7])], { pad: 0 });
    assert.deepEqual([c!.t0, c!.t1], [0, 2]);
    assert.deepEqual(c!.source, [5, 7], "source is the part of the silence inside the clip");
    const [d] = toTimelineCuts(ctx, p, [sil([13, 30])], { pad: 0 });
    assert.deepEqual([d!.t0, d!.t1], [8, 10]);
    assert.deepEqual(d!.source, [13, 15]);
    assert.deepEqual(toTimelineCuts(ctx, p, [sil([20, 30]), sil([0, 5])], { pad: 0 }), [], "outside the clip");
  });

  test("clips whose audio is not heard make no cut: muted clip, muted track, media without audio", () => {
    const muted = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100, { muted: true })] }]);
    assert.deepEqual(toTimelineCuts(ctx, muted, [sil([10, 12])], { pad: 0 }), []);
    const mutedTrack = project([{ id: "v1", kind: "video", muted: true, clips: [clip("c1", 0, 0, 100)] }]);
    assert.deepEqual(toTimelineCuts(ctx, mutedTrack, [sil([10, 12])], { pad: 0 }), []);
    const silent = project([{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m2", at: 0, in: 0, out: 100 }] }]);
    assert.deepEqual(toTimelineCuts(ctx, silent, [{ mediaId: "m2", kind: "silence", ranges: [one(10, 12)] }], { pad: 0 }), []);
  });

  test("a hidden video track still has audio; audio-only tracks count", () => {
    const hidden = project([{ id: "v1", kind: "video", hidden: true, clips: [clip("c1", 0, 0, 100)] }]);
    assert.equal(toTimelineCuts(ctx, hidden, [sil([10, 12])], { pad: 0 }).length, 1);
    const audioOnly = project([
      { id: "v1", kind: "video", muted: true, clips: [clip("c1", 0, 0, 100)] },
      { id: "a1", kind: "audio", clips: [clip("c2", 0, 0, 100)] },
    ]);
    assert.deepEqual(toTimelineCuts(ctx, audioOnly, [sil([10, 12])], { pad: 0 }).map((c) => [c.t0, c.t1]), [[10, 12]]);
  });

  test("the same source on linked picture and sound tracks gives one cut", () => {
    const linked = project([
      { id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100)] },
      { id: "a1", kind: "audio", clips: [clip("c2", 0, 0, 100)] },
    ]);
    assert.equal(toTimelineCuts(ctx, linked, [sil([10, 12])], { pad: 0 }).length, 1);
  });

  test("a source range shown by several clips maps to each place, sorted by time", () => {
    const p = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 20), clip("c2", 20, 10, 30)] }]);
    const cuts = toTimelineCuts(ctx, p, [sil([15, 17])], { pad: 0 });
    assert.deepEqual(cuts.map((c) => [c.t0, c.t1]), [[15, 17], [25, 27]]);
  });

  test("a reordered timeline maps each range where it now is", () => {
    const p = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 50, 60), clip("c2", 10, 0, 10)] }]);
    const cuts = toTimelineCuts(ctx, p, [sil([2, 4], [52, 54])], { pad: 0 });
    assert.deepEqual(cuts.map((c) => [c.t0, c.t1, c.source]), [[2, 4, [52, 54]], [12, 14, [2, 4]]]);
  });

  test("a range crossing two clips is cut in both, each clipped to its own part", () => {
    const p = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 10), clip("c2", 30, 10, 20)] }]);
    assert.deepEqual(toTimelineCuts(ctx, p, [sil([8, 13])], { pad: 0 }).map((c) => [c.t0, c.t1]), [[8, 10], [30, 33]]);
  });

  test("overlapping and touching cuts merge (the longest part decides the kind); separated ones stay apart", () => {
    const cuts = toTimelineCuts(ctx, whole, [sil([10, 12], [20, 22]), fil([11.5, 11.8, '"um"'], [22, 22.3, '"uh"'])], { pad: 0, fillerPad: 0 });
    assert.deepEqual(cuts.map((c) => [c.t0, c.t1, c.kind, c.text]), [
      [10, 12, "silence", undefined],
      [20, 22.3, "silence", undefined], // the filler touches the pause: one cut
    ]);
    assert.deepEqual(cuts[0]!.source, [10, 12]);
    assert.equal(toTimelineCuts(ctx, whole, [sil([10, 12], [12.5, 13])], { pad: 0 }).length, 2, "a gap keeps them apart");
  });

  test("a pause across an earlier cut: context words come from the clip that holds the hit, source is the part inside that clip, and the two parts merge", () => {
    // source 10-12 was cut out earlier (a word "gone" lived there); c2 follows c1 on the timeline
    const p = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 10), clip("c2", 10, 12, 30)] }]);
    const words = [word("one", 1, 2), word("two", 7, 7.5), word("gone", 10.5, 11.5), word("three", 16, 16.5)];
    const planned = planTimelineCuts(ctx, p, [{ mediaId: "m1", kind: "silence", words, ranges: [one(7.6, 15.5)] }], { pad: 0 });
    assert.equal(planned.cuts.length, 1, "touching parts merge into one cut");
    const [c] = planned.cuts;
    assert.deepEqual([c!.t0, c!.t1], [7.6, 13.5]);
    assert.deepEqual(c!.source, [7.6, 15.5]);
    assert.ok(!/gone/.test(c!.text ?? ""), c!.text);
    // each part alone (no merge): the hit in c1 sees "two" and then the end of the clip, the hit in c2 the start of the clip and "three"
    const apart = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 10), clip("c2", 20, 12, 30)] }]);
    const parts = planTimelineCuts(ctx, apart, [{ mediaId: "m1", kind: "silence", words, ranges: [one(7.6, 15.5)] }], { pad: 0 }).cuts;
    assert.deepEqual(parts.map((x) => [x.t0, x.t1, x.source, x.text]), [
      [7.6, 10, [7.6, 10], `…"one two" ▸ (end)…`],
      [20, 23.5, [12, 15.5], `…(start) ▸ "three"…`],
    ]);
  });

  test("text of a silence is carried", () => {
    const [c] = toTimelineCuts(ctx, whole, [{ mediaId: "m1", kind: "silence", ranges: [one(10, 12, "…around…")] }], { pad: 0 });
    assert.equal(c!.text, "…around…");
  });
});

describe("filler lists per language", () => {
  test("built-in lists by transcript language; er and mm are never in them", () => {
    assert.deepEqual(fillerWordsFor("en", []), { words: ["um", "uh", "uhm", "erm", "hmm", "ah"], source: "builtin" });
    assert.deepEqual(fillerWordsFor("de", []).words, ["äh", "ähm", "öhm", "hm"]);
    assert.equal(fillerWordsFor("en-US", []).source, "builtin");
    assert.equal(fillerWordsFor("DE", []).source, "builtin");
    assert.deepEqual(fillerWordsFor("fr", []), { words: [], source: "none" });
    assert.deepEqual(fillerWordsFor("de", ["like"]), { words: ["like"], source: "setting" }, "an override replaces the built-in list");
    for (const list of Object.values(BUILTIN_FILLERS)) assert.ok(!list.includes("er") && !list.includes("mm"));
  });

  test("German 'er sagt äh ja' loses only the äh", () => {
    const t: Transcript = { ...transcript([word("er", 0, 0.2), word("sagt", 0.3, 0.6), word("äh", 0.7, 0.9), word("ja", 1, 1.3)]), language: "de" };
    assert.deepEqual(findFillers(t, fillerWordsFor("de", []).words).map((f) => f.text), ["äh"]);
    const en: Transcript = { ...t, language: "en" };
    assert.deepEqual(findFillers(en, fillerWordsFor("en", []).words), [], "no äh or er in the English list");
  });
});

describe("filler cuts stay inside the gap between neighbouring words", () => {
  test("bounds are the end of the word before and the start of the word after the run", () => {
    const t = transcript([word("so", 0, 1), word("um", 1, 1.3), word("uh", 1.3, 1.5), word("well", 1.5, 2)]);
    assert.deepEqual(findFillers(t, ["um", "uh"]).map((f) => [f.bounds, f.words]), [[[1, 1.5], 2]]);
    assert.deepEqual(findFillers(transcript([word("um", 0.2, 0.4)]), ["um"])[0]!.bounds, [0, Number.POSITIVE_INFINITY]);
  });

  test("contiguous neighbours: the cut is exactly the word; with gaps it grows by fillerPad but no further", () => {
    const whole = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100)] }]);
    const tight = findFillers(transcript([word("so", 0, 1), word("um", 1, 1.3), word("well", 1.3, 2)]), ["um"]);
    const [a] = toTimelineCuts(ctx, whole, [{ mediaId: "m1", kind: "filler", ranges: tight }], { pad: 0.15, fillerPad: 0.1 });
    near(a!.t0, 1, 1e-3);
    near(a!.t1, 1.3, 1e-3);
    const loose = findFillers(transcript([word("so", 0, 0.95), word("um", 1, 1.3), word("well", 1.36, 2)]), ["um"]);
    const [b] = toTimelineCuts(ctx, whole, [{ mediaId: "m1", kind: "filler", ranges: loose }], { pad: 0.15, fillerPad: 0.1 });
    near(b!.t0, 0.95, FRAME, "stops at the end of 'so', not at 0.9");
    near(b!.t1, 1.36, FRAME, "stops at the start of 'well', not at 1.4");
    const roomy = findFillers(transcript([word("so", 0, 0.5), word("um", 1, 1.3), word("well", 2, 3)]), ["um"]);
    const [c] = toTimelineCuts(ctx, whole, [{ mediaId: "m1", kind: "filler", ranges: roomy }], { pad: 0.15, fillerPad: 0.1 });
    near(c!.t0, 0.9, FRAME);
    near(c!.t1, 1.4, FRAME);
  });

  test("filler words are counted per source word, also when a pause absorbs them", () => {
    const whole = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100)] }]);
    const run = findFillers(transcript([word("a", 0, 1), word("um", 5, 5.2), word("uh", 5.2, 5.4), word("b", 9, 10)]), ["um", "uh"]);
    const cuts = toTimelineCuts(ctx, whole, [sil([3, 8]), { mediaId: "m1", kind: "filler", ranges: run }], { pad: 0 });
    assert.equal(cuts.length, 1);
    assert.equal(cuts[0]!.kind, "silence");
    assert.equal(cuts[0]!.words, 2);
  });
});

describe("silent clips", () => {
  test("ranges shown only by muted clips (or volume 0) are skipped and reported, not cut", () => {
    const silent = project([{ id: "v1", kind: "video", clips: [clip("c1", 0, 0, 50, { muted: true }), clip("c2", 50, 50, 100, { volume: 0 })] }]);
    const { cuts, skipped } = planTimelineCuts(ctx, silent, [sil([10, 12], [60, 62])], { pad: 0 });
    assert.deepEqual(cuts, []);
    assert.deepEqual(skipped.map((s) => [s.kind, s.source, s.clips]), [["silence", [10, 12], ["c1"]], ["silence", [60, 62], ["c2"]]]);
  });

  test("a muted picture clip with audible sound on another track is not a skip", () => {
    const linked = project([
      { id: "v1", kind: "video", clips: [clip("c1", 0, 0, 100, { muted: true })] },
      { id: "a1", kind: "audio", clips: [clip("c2", 0, 0, 100)] },
    ]);
    const { cuts, skipped } = planTimelineCuts(ctx, linked, [sil([10, 12])], { pad: 0 });
    assert.equal(cuts.length, 1);
    assert.deepEqual(skipped, []);
  });
});

describe("applyKeep", () => {
  const cut = (t0: number, t1: number, kind: "silence" | "filler" = "silence") => ({ t0, t1, kind, media: "m1", source: [t0, t1] as [number, number] });
  test("a pause is shortened or split around a kept range, short leftovers go", () => {
    assert.deepEqual(applyKeep([cut(10, 20)], [[12, 14]], 30).cuts.map((c) => [c.t0, c.t1]), [[10, 12], [14, 20]]);
    assert.deepEqual(applyKeep([cut(10, 20)], [[5, 12]], 30).cuts.map((c) => [c.t0, c.t1]), [[12, 20]]);
    assert.deepEqual(applyKeep([cut(10, 20)], [[10.03, 20]], 30).cuts, [], "0.03 s left is under 2 frames");
    assert.deepEqual(applyKeep([cut(10, 20)], [[20, 30]], 30), { cuts: [cut(10, 20)], affected: 0 }, "touching is not overlapping");
  });
  test("a filler word that touches a kept range stays whole", () => {
    assert.deepEqual(applyKeep([cut(10, 10.3, "filler"), cut(50, 60)], [[10.2, 11]], 30), { cuts: [cut(50, 60)], affected: 1 });
  });
});

describe("detectSilences on the talk fixture", { skip: haveTalk ? false : "run `node scripts/make-fixtures.mjs --talk` first" }, () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await makeTempDir("aive-silence-");
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("finds the known pauses and caches the result", async () => {
    const truth = JSON.parse(fs.readFileSync(TRUTH, "utf8")) as { silences: { t0: number; t1: number }[] };
    const info = await ctx.aive.media.probe(TALK);
    const media = { id: "m1", file: TALK, projectDir: tmp, info };
    const found = await detectSilences(ctx, media, { noiseDb: -35, minSilence: 1.0 });
    // The fixture's truth is approximate for the TTS pause inside "um, sorry, uh" (its generator says so), and the
    // gaps between scenes are silent too: every truth pause must be inside a detected one, within 0.5 s at the edges.
    for (const s of truth.silences.filter((x) => x.t1 - x.t0 >= 1.0)) {
      const hit = found.find((f) => Math.min(f.t1, s.t1) - Math.max(f.t0, s.t0) >= 0.75 * (s.t1 - s.t0));
      assert.ok(hit, `no detected silence for ${JSON.stringify(s)} in ${JSON.stringify(found)}`);
      near(hit.t0, s.t0, 0.5, `start of ${JSON.stringify(s)}`);
      near(hit.t1, s.t1, 0.5, `end of ${JSON.stringify(s)}`);
    }
    assert.ok(found.every((f) => f.t1 - f.t0 >= 1.0 - 0.01), "none shorter than minSilence");

    // Cached at the 0.2 s floor per noise level: another --min filters the cache and never decodes again.
    const gone = { ...media, file: path.join(tmp, "missing.mp4") };
    assert.deepEqual(await detectSilences(ctx, gone, { noiseDb: -35, minSilence: 1.0 }), found);
    const lower = await detectSilences(ctx, gone, { noiseDb: -35, minSilence: 0.5 });
    assert.ok(lower.length >= found.length && lower.every((s) => s.t1 - s.t0 >= 0.5 - 0.01));
    const floor = await detectSilences(ctx, gone, { noiseDb: -35, minSilence: 0.2 });
    assert.ok(floor.length >= lower.length);
    await assert.rejects(detectSilences(ctx, gone, { noiseDb: -40, minSilence: 1.0 }), "another noise level decodes again");
  });

  test("media without audio gives no silences and no ffmpeg run", async () => {
    const info = await ctx.aive.media.probe(TALK);
    assert.deepEqual(await detectSilences(ctx, { id: "m1", file: path.join(tmp, "nope.mp4"), projectDir: tmp, info: { ...info, hasAudio: false } }, { noiseDb: -35, minSilence: 0.7 }), []);
  });
});
