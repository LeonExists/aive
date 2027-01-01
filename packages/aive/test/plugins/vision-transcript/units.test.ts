/** Pure parts of the vision-transcript plugin's transcription: whisper JSON parsing, chunk planning and merging, audio helpers. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { TranscriptWord } from "../../../src/core/types.ts";
import { mergeChunks, parseWhisperJson, planChunks, PLUGIN_VERSION, type ChunkData } from "../../../plugins/vision-transcript/transcribe.ts";
import { buildWindows, chunkSilence, composeWindow, encodeWav, frameLevels, mapWindowWord, parseWav, placeWords, relocateToSound, silenceAround, silentFrames, snapToSound, speechRanges, splitThreshold, wordThreshold, type RawWord } from "../../../plugins/vision-transcript/wav.ts";

/** A whisper token as `-ojf` writes it (times in ms). */
const tok = (text: string, from: number, to: number, p = 0.9): { text: string; offsets: { from: number; to: number }; p: number } => ({ text, offsets: { from, to }, p });
/** A whisper JSON document (as latin1 text, like the plugin reads it). */
const doc = (segments: ReturnType<typeof tok>[][], language = "en"): string =>
  Buffer.from(JSON.stringify({ result: { language }, transcription: segments.map((tokens) => ({ tokens })) }), "utf8").toString("latin1");

test("the plugin version matches its manifest", async () => {
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL("../../../plugins/vision-transcript/aive-plugin.json", import.meta.url)), "utf8")) as { name: string; version: string };
  assert.equal(manifest.name, "vision-transcript");
  assert.equal(manifest.version, PLUGIN_VERSION);
});

test("parseWhisperJson joins tokens into words, attaches punctuation and skips special tokens", () => {
  const run = parseWhisperJson(doc([[
    tok("[_BEG_]", 0, 0), tok(" Hello", 500, 900, 0.9), tok(",", 900, 950, 0.5), tok(" and", 950, 1200, 0.7), tok(" wel", 1300, 1500, 0.8), tok("come", 1500, 1800, 0.6),
    tok(".", 1800, 1850, 0.99), tok("[_TT_92]", 1850, 1850),
  ]]));
  assert.deepEqual(run.words.map((w) => w.w), ["Hello,", "and", "welcome."]);
  assert.deepEqual(run.words.map((w) => [w.t0, w.t1]), [[0.5, 0.95], [0.95, 1.2], [1.3, 1.85]]);
  assert.equal(run.words[2]?.p, 0.7, "mean confidence of the word's tokens, punctuation left out");
  assert.deepEqual(run.segments, [[0, 3]]);
  assert.equal(run.language, "en");
});

test("parseWhisperJson: an opening quote goes with the next word, a lone dash with the previous one", () => {
  const run = parseWhisperJson(doc([[tok(' "', 0, 50), tok("Um", 100, 400), tok(",", 400, 420), tok(" -", 420, 440), tok(" sorry", 500, 900)]]));
  assert.deepEqual(run.words.map((w) => w.w), ['"Um,-', "sorry"]);
});

test("parseWhisperJson rebuilds characters that whisper split over two tokens", () => {
  const bytes = Buffer.from(" für", "utf8"); // "ü" is two bytes
  const split = [bytes.subarray(0, 2).toString("latin1"), bytes.subarray(2, 3).toString("latin1"), bytes.subarray(3).toString("latin1")];
  const raw = `{"result":{"language":"de"},"transcription":[{"tokens":[{"text":${JSON.stringify(split[0])},"offsets":{"from":0,"to":100},"p":1},{"text":${JSON.stringify(split[1])},"offsets":{"from":100,"to":200},"p":1},{"text":${JSON.stringify(split[2])},"offsets":{"from":200,"to":300},"p":1}]}]}`;
  const run = parseWhisperJson(Buffer.from(raw, "latin1").toString("latin1"));
  assert.deepEqual(run.words.map((w) => w.w), ["für"]);
  assert.equal(run.language, "de");
});

test("parseWhisperJson drops annotation segments and lengthens zero-length words", () => {
  const run = parseWhisperJson(doc([
    [tok(" [BLANK_AUDIO]", 0, 2000)],
    [tok(" ♪♪", 2000, 3000)],
    [tok(" this", 3100, 3100), tok(" is", 3400, 3400), tok(" it", 4000, 4000)],
  ]));
  assert.deepEqual(run.words.map((w) => w.w), ["this", "is", "it"]);
  assert.deepEqual(run.segments, [[0, 3]]);
  assert.deepEqual(run.words.map((w) => [w.t0, w.t1]), [[3.1, 3.3], [3.4, 3.6], [4, 4.1]]);
});

test("planChunks: chunks of the step length with 2.5 s of context on both sides, a tiny tail folded in", () => {
  assert.deepEqual(planChunks(100, 600), [{ from: 0, to: 100, own0: 0, own1: 100 }]);
  const plans = planChunks(180, 60);
  assert.equal(plans.length, 3);
  assert.deepEqual(plans[1], { from: 57.5, to: 122.5, own0: 60, own1: 120 });
  assert.deepEqual(plans[2], { from: 117.5, to: 180, own0: 120, own1: 180 });
  assert.equal(planChunks(121, 60).length, 2, "a 1 s tail does not get its own chunk");
  assert.equal(planChunks(0.5, 60).length, 1);
});

const word = (w: string, t0: number, t1: number): TranscriptWord => ({ w, t0, t1, p: 0.9 });

test("mergeChunks keeps each word once (by midpoint), sorted, clamped and non-overlapping, and rebuilds segments", () => {
  const plans = planChunks(20, 10); // two chunks: own [0,10) and [10,20]; decoded 0..12.5 and 7.5..20
  const a: ChunkData = { format: "c1", index: 0, language: "en", words: [word("one", 1, 2), word("two", 8, 9), word("three", 9.8, 10.6), word("four", 11, 12)], segments: [[0, 2], [2, 4]] };
  const b: ChunkData = { format: "c1", index: 1, language: "en", words: [word("two", 8.02, 9.0), word("three", 9.8, 10.6), word("four", 11, 12.2), word("five", 19, 21)], segments: [[0, 3], [3, 4]] };
  const merged = mergeChunks([a, b], plans, 20);
  assert.deepEqual(merged.words.map((w) => w.w), ["one", "two", "three", "four", "five"]);
  assert.equal(merged.words[2]?.t0, 9.8, "midpoint 10.2 belongs to chunk 1, whose copy is used");
  assert.equal(merged.words[4]?.t1, 20, "clamped to the duration");
  assert.deepEqual(merged.segments.map((s) => [s.text, s.words]), [["one two", [0, 2]], ["three four", [2, 4]], ["five", [4, 5]]]);
  assert.ok(merged.words.every((w, i) => i === 0 || (merged.words[i - 1] as TranscriptWord).t1 <= w.t0), "no overlaps");
  assert.equal(merged.segments[1]?.t0, 9.8);
});

/** Sine parts: [seconds, level] with level false = digital silence, true = loud (peak 8000) or a peak value. */
function signal(parts: [number, boolean | number][]): Int16Array {
  const out = new Int16Array(parts.reduce((n, [s]) => n + Math.round(s * 16000), 0));
  let at = 0;
  for (const [s, level] of parts) {
    const n = Math.round(s * 16000);
    const peak = level === true ? 8000 : level === false ? 0 : level;
    for (let i = 0; i < n; i++) out[at + i] = Math.round(peak * Math.sin((2 * Math.PI * 300 * i) / 16000));
    at += n;
  }
  return out;
}

const levelsOf = (parts: [number, boolean | number][]): Float32Array => frameLevels({ rate: 16000, samples: signal(parts) });

test("WAV round trip and loudness frames", () => {
  const samples = signal([[0.5, true], [0.5, false]]);
  const back = parseWav(encodeWav({ rate: 16000, samples }));
  assert.equal(back.rate, 16000);
  assert.deepEqual(Array.from(back.samples.subarray(0, 50)), Array.from(samples.subarray(0, 50)));
  const levels = frameLevels(back);
  assert.equal(levels.length, 100);
  assert.ok((levels[10] as number) > -20 && (levels[80] as number) === -100);
  assert.throws(() => parseWav(Buffer.from("nope")), /not a WAV/);
});

test("thresholds: clean audio gets the lowest, quiet speech is never called silent, a loud floor stops at the cap", () => {
  const clean = levelsOf([[1, false], [1, true], [1, false], [1, true]]);
  assert.equal(wordThreshold(clean), -55);
  assert.equal(splitThreshold(clean), -49);
  // speech at about -44 dBFS over digital silence: relative to its own level, not an absolute one
  const quiet = levelsOf([[1, false], [1, 300], [1, false], [1, 300]]);
  assert.equal(wordThreshold(quiet), -55);
  assert.ok(chunkSilence(quiet).word.slice(110, 190).every((v) => v === 0), "quiet speech is not silence");
  // a noisy room: floor about -24 dBFS, speech about -9 dBFS
  const noisy = levelsOf([[3, 3000], [1, 16000], [3, 3000], [1, 16000]]);
  assert.equal(wordThreshold(noisy), -45, "capped");
  assert.equal(splitThreshold(noisy), -39);
  const s = chunkSilence(noisy);
  assert.ok(s.reliable && s.word.every((v) => v === 0), "the noise counts as sound, nothing is split");
  // capped threshold and most of the chunk below it: silence cannot be told, so nothing is split or trimmed
  const murky = levelsOf([[7, 146], [3, true]]); // about -50 dBFS for 70 % of the time, loud for 30 %
  const m = chunkSilence(murky);
  assert.equal(m.reliable, false);
  assert.ok(m.split.every((v) => v === 0) && m.word.every((v) => v === 0));
  assert.equal(chunkSilence(new Float32Array(0)).reliable, true);
});

test("speechRanges cuts at silences of 1.5 s or more, keeping 0.3 s around each piece, and ignores clicks", () => {
  // silence 0-2, sound 2-4, silence 4-5.4 (too short to split), sound 5.4-6.4, silence 6.4-9.4, click 9.4-9.45, silence 9.45-11.45, sound 11.45-12.45
  const levels = levelsOf([[2, false], [2, true], [1.4, false], [1, true], [3, false], [0.05, true], [2, false], [1, true]]);
  const r = speechRanges(chunkSilence(levels).split).map((x) => [Number(x.t0.toFixed(2)), Number(x.t1.toFixed(2))]);
  assert.deepEqual(r, [[1.7, 6.7], [11.15, 12.45]]);
  assert.deepEqual(speechRanges(chunkSilence(levelsOf([[5, false]])).split), []);
  // a one-word answer of 0.15 s between long silences is kept
  const short = speechRanges(chunkSilence(levelsOf([[3, false], [0.15, true], [3, false]])).split);
  assert.equal(short.length, 1);
});

test("snapToSound trims a word to the sound, relocateToSound moves a word onto free sound before it", () => {
  // sound 1.0-1.5 and 3.0-3.4, silence elsewhere (100 frames per second)
  const silent = silentFrames(levelsOf([[1, false], [0.5, true], [1.5, false], [0.4, true], [0.6, false]]), -55);
  const snapped = snapToSound(0.8, 3.2, silent);
  assert.ok(snapped !== null && Math.abs(snapped.t0 - 0.98) < 0.011 && Math.abs(snapped.t1 - 1.52) < 0.011, JSON.stringify(snapped));
  assert.equal(snapToSound(1.8, 2.6, silent), null, "wholly silent");
  const moved = relocateToSound(1.8, 2.6, silent);
  assert.ok(moved !== null && Math.abs(moved.t0 - 1.15) < 0.011 && Math.abs(moved.t1 - 1.5) < 0.011, JSON.stringify(moved));
  assert.equal(relocateToSound(1.8, 2.6, silent, 1.5), null, "sound that an earlier word owns is not free");
  assert.equal(relocateToSound(5.5, 5.9, silent), null, "no sound within reach");
  assert.deepEqual(snapToSound(1.1, 1.3, silent), { t0: 1.1, t1: 1.3 }, "inside the sound: unchanged");
});

const raw = (w: string, t0: number, t1: number, p: number): RawWord => ({ w, t0, t1, p, seg: 0 });

test("placeWords: a hallucinated word in silence cannot steal the sound of real words or scramble the order", () => {
  const silent = silentFrames(levelsOf([[1, false], [0.6, true], [2, false]]), -55); // sound 1.0-1.6 only
  const a = raw("A", 1.0, 1.3, 0.9);
  const b = raw("B", 1.3, 1.6, 0.9);
  const low = placeWords([a, b, raw("C", 2.2, 2.5, 0.3)], silent);
  assert.deepEqual(low.words.map((w) => [w.w, w.t0, w.t1]), [["A", 1, 1.3], ["B", 1.3, 1.6]], "low confidence in silence: dropped");
  assert.equal(low.changed, 1);
  const high = placeWords([a, b, raw("C", 2.2, 2.5, 0.9)], silent);
  assert.deepEqual(high.words.map((w) => w.w), ["A", "B"], "confident but in a pause with no free sound near: dropped, not kept at whisper's time and not moved onto B's sound");
  assert.equal(high.changed, 1);
  assert.ok(high.words.every((w, i) => i === 0 || (high.words[i - 1] as RawWord).t1 <= w.t0), "in order");
  // the same in a short gap (under a second of silence): whisper's time is only a little off, so the word stays
  const gap = silentFrames(levelsOf([[0.4, false], [0.6, true], [0.5, false], [1, true]]), -55); // quiet 0-0.4, sound 0.4-1.0, quiet 1.0-1.5, sound 1.5-2.5
  const short = placeWords([raw("A", 0.4, 1.0, 0.9), raw("B", 1.1, 1.4, 0.9)], gap);
  assert.deepEqual(short.words.map((w) => [w.w, w.t0, w.t1]), [["A", 0.4, 1], ["B", 1.1, 1.4]]);
  assert.ok(silenceAround(1.1, 1.4, gap) < 1 && silenceAround(2.2, 2.5, silent) >= 1);
  // free sound before a confident silent word: it moves there
  const free = placeWords([raw("A", 1.0, 1.2, 0.9), raw("X", 2.2, 2.5, 0.9)], silent);
  assert.deepEqual([free.words[1]?.w, free.words[1]?.t0 !== undefined && free.words[1].t0 >= 1.2 && free.words[1].t1 <= 1.6], ["X", true]);
  // ordinary words that overlap a little are kept in order (merging trims the previous one later)
  const loud = silentFrames(levelsOf([[3, true]]), -55);
  const overlap = placeWords([raw("A", 0.5, 1.0, 0.9), raw("B", 0.9, 1.5, 0.9), raw("C", 0.8, 1.6, 0.9)], loud);
  assert.deepEqual(overlap.words.map((w) => [w.w, w.t0, w.t1]), [["A", 0.5, 1.0], ["B", 0.9, 1.5], ["C", 0.9, 1.6]]);
});

test("placeWords: a confident first word that whisper put a little before the sound (after a long pause) is moved onto the start of the sound, not dropped", () => {
  // a long pause, then sound 3.0-5.0 s ("As you can see"): whisper says "As" at 2.7-2.86, 0.3 s early
  const silent = silentFrames(levelsOf([[3, false], [2, true]]), -55);
  const placed = placeWords([raw("As", 2.7, 2.86, 0.62), raw("you", 3.01, 3.11, 0.99), raw("can", 3.11, 3.36, 0.99)], silent);
  assert.deepEqual(placed.words.map((w) => w.w), ["As", "you", "can"]);
  const as = placed.words[0] as RawWord;
  assert.ok(as.t0 >= 2.98 && as.t1 <= 3.2, `"As" sits on the start of the sound: ${JSON.stringify(as)}`);
  // no sound within half a second, or not confident: still dropped
  const far = silentFrames(levelsOf([[4, false], [1, true]]), -55);
  assert.deepEqual(placeWords([raw("As", 2.7, 2.86, 0.9)], far).words, []);
  assert.deepEqual(placeWords([raw("As", 2.7, 2.86, 0.3), raw("x", 3.01, 3.11, 0.99)], silent).words.map((w) => w.w), ["x"]);
});

test("placeWords: a word that whisper starts late, after a pause, is pulled back to the start of the sound that no other word claims", () => {
  // sound 0-1 ("A"), pause 1-1.6, sound 1.6-3.0 ("B c"): whisper starts B at 2.2, 0.6 s late
  const silent = silentFrames(levelsOf([[1, true], [0.6, false], [1.4, true]]), -55);
  const placed = placeWords([raw("A", 0.2, 0.9, 0.9), raw("B", 2.2, 2.4, 0.9), raw("c", 2.4, 2.9, 0.9)], silent);
  const t0 = placed.words.map((w) => Number(w.t0.toFixed(2)));
  assert.ok(Math.abs(t0[1] as number - 1.6) < 0.03, `B starts with the sound: ${t0.join(",")}`);
  assert.equal(t0[2], 2.4, "a word in the middle of the sound stays where whisper put it");
  assert.equal(t0[0], 0.2);
  // a word deep in a long unbroken sound is not pulled anywhere
  const long = silentFrames(levelsOf([[0.5, false], [6, true]]), -55);
  assert.equal(placeWords([raw("X", 4, 4.3, 0.9)], long).words[0]?.t0, 4);
});

test("windows: short pieces are packed into windows of up to 12 s with a 0.5 s gap, and words map back to the piece holding their midpoint", () => {
  const ranges = [{ t0: 1, t1: 6 }, { t0: 10, t1: 15 }, { t0: 20, t1: 25 }, { t0: 30, t1: 50 }];
  const windows = buildWindows(ranges);
  assert.deepEqual(windows.map((w) => w.entries.length), [2, 1, 1], "5 + 0.5 + 5 fits, a third piece would not; a piece longer than a window gets its own");
  assert.deepEqual(windows[0]?.entries, [{ compact: 0, start: 1, length: 5 }, { compact: 5.5, start: 10, length: 5 }]);
  assert.equal(windows[0]?.seconds, 10.5);
  assert.equal(windows[2]?.seconds, 20);
  const pcm = { rate: 16000, samples: Int16Array.from({ length: 100 * 16000 }, (_, i) => (i % 16000 < 8000 ? 1 : 2)) };
  const audio = composeWindow(pcm, windows[0] as (typeof windows)[number]);
  assert.equal(audio.samples.length, 10.5 * 16000);
  assert.equal(audio.samples[2 * 16000], 1, "composed second 2 is source second 3 (first half of a period)");
  assert.equal(audio.samples[2.75 * 16000], 2, "composed 2.75 is source 3.75 (second half)");
  assert.ok(audio.samples.subarray(5 * 16000, 5.5 * 16000).every((v) => v === 0), "digital silence in the gap");
  const entries = (windows[0] as (typeof windows)[number]).entries;
  assert.deepEqual(mapWindowWord(entries, 2, 3), { t0: 3, t1: 4, entry: 0 });
  assert.deepEqual(mapWindowWord(entries, 6, 7), { t0: 10.5, t1: 11.5, entry: 1 });
  // straddling or inside the gap: the midpoint decides (nearer piece in the gap), the word is clamped into its piece
  assert.deepEqual(mapWindowWord(entries, 4.6, 5.6), { t0: 5.6, t1: 6, entry: 0 });
  assert.deepEqual(mapWindowWord(entries, 5.4, 6.2), { t0: 10, t1: 10.7, entry: 1 });
  assert.deepEqual(mapWindowWord(entries, 5.3, 5.4), { t0: 10, t1: 10, entry: 1 }, "in the gap, nearer the next piece");
  assert.deepEqual(mapWindowWord(entries, 10.2, 11), { t0: 14.7, t1: 15, entry: 1 }, "past the end of the last piece: clamped");
});
