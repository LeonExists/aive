/**
 * Transcription end to end: whisper.cpp on the talk fixture (tiny.en), chunking, resume, cache and error cases.
 * Tests that need whisper-cli and the tiny.en model are skipped with a reason when either is missing.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import type { MediaInfo, Transcript, TranscriptWord } from "../../../src/core/types.ts";
import { ALGORITHM, extractArgs, planChunks, transcribe, type TranscribeMedia, type TranscribeOptions } from "../../../plugins/vision-transcript/transcribe.ts";
import { parseWav } from "../../../plugins/vision-transcript/wav.ts";
import { makeTempDir, makeTestVideo } from "../../helpers/media.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const FIXTURE = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const MODEL = "tiny.en";

const base = testContext();
const whisperBin = base.aive.tool("whisper-cli");
const modelFile = path.join(base.aive.paths.global().models, "whisper", `ggml-${MODEL}.bin`);
const hasWhisper = spawnSync(whisperBin, ["--help"], { stdio: "ignore" }).error === undefined;
const hasModel = existsSync(modelFile);
const skipReason = !hasWhisper ? `whisper-cli not found (${whisperBin}); run scripts/dev-setup.sh` : !hasModel ? `model ${MODEL} not found (${modelFile}); run node scripts/fetch-models.mjs` : false;

interface Truth {
  lines: { scene: number; t0: number; t1: number; text: string }[];
  silences: { t0: number; t1: number }[];
}

/** Lower case letters and digits only, for comparing spoken words with the script. */
const norm = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']/g, "");

/** Words of a text in a canonical form, so "30%" and "thirty percent", "3-step" and "three-step" compare equal
 *  (the OS voices and Whisper disagree on how to write numbers). */
const NUMBER_WORDS: Record<string, string> = { "1": "one", "2": "two", "3": "three", "30": "thirty", okay: "ok" };
const canon = (text: string): string[] =>
  text.toLowerCase().replace(/%/g, " percent").replace(/-/g, " ").split(/\s+/).map(norm).filter((x) => x !== "").map((x) => NUMBER_WORDS[x] ?? x);

/** Wraps a context so whisper runs are recorded, progress calls collected and `after` can react to a finished whisper run. */
function spy(ctx: PluginContext, hooks: { onWhisperDone?: (runs: number) => void; stderr?: (line: string, run: number) => string } = {}): { ctx: PluginContext; whisperRuns: string[][]; cwds: (string | undefined)[]; progress: { label: string; fraction: number }[]; logs: string[] } {
  const whisperRuns: string[][] = [];
  const cwds: (string | undefined)[] = [];
  const progress: { label: string; fraction: number }[] = [];
  const logs: string[] = [];
  const aive = {
    ...ctx.aive,
    progress: (label: string, fraction: number) => progress.push({ label, fraction }),
    log: (line: string) => logs.push(line),
    process: {
      run: async (bin: string, args: string[], opts?: Parameters<typeof ctx.aive.process.run>[2]) => {
        const isWhisper = path.basename(bin).startsWith("whisper");
        if (isWhisper) {
          whisperRuns.push(args);
          cwds.push(opts?.cwd);
        }
        const run = whisperRuns.length;
        const rewrite = isWhisper ? hooks.stderr : undefined;
        const result = await ctx.aive.process.run(bin, args, rewrite === undefined || opts === undefined ? opts : { ...opts, onStderrLine: (line) => opts.onStderrLine?.(rewrite(line, run)) });
        if (isWhisper) hooks.onWhisperDone?.(whisperRuns.length);
        return result;
      },
    },
  };
  return { ctx: { ...ctx, aive }, whisperRuns, cwds, progress, logs };
}

let tmp: string;
let fixtureInfo: MediaInfo | undefined;
let truth: Truth | undefined;
/** Where the fixture's media entry lives: each test uses its own media id so results never come from another test's cache. */
const mediaOf = (id: string, info: MediaInfo, file: string): TranscribeMedia => ({ id, file, ref: { path: file, info }, projectDir: tmp });
const opts = (o: Partial<TranscribeOptions> = {}): TranscribeOptions => ({ model: MODEL, language: "auto", chunkSeconds: 600, threads: 2, ...o });

before(async () => {
  tmp = await makeTempDir("aive-vt-");
  if (!existsSync(FIXTURE) || !existsSync(TRUTH)) spawnSync(process.execPath, [path.join(ROOT, "scripts", "make-fixtures.mjs"), "--talk"], { cwd: ROOT, stdio: "ignore" });
  if (existsSync(FIXTURE) && existsSync(TRUTH)) {
    fixtureInfo = await base.aive.media.probe(FIXTURE);
    truth = JSON.parse(await readFile(TRUTH, "utf8")) as Truth;
  }
});
after(() => rm(tmp, { recursive: true, force: true }));

/** Fraction of `a`'s words that have a same-text word in `b` starting within `tol` seconds (each used once). */
function matchFraction(a: TranscriptWord[], b: TranscriptWord[], tol: number): number {
  const used = new Set<number>();
  let hit = 0;
  for (const w of a) {
    const i = b.findIndex((x, k) => !used.has(k) && norm(x.w) === norm(w.w) && Math.abs(x.t0 - w.t0) <= tol);
    if (i >= 0) {
      used.add(i);
      hit++;
    }
  }
  return hit / Math.max(a.length, b.length);
}

describe("talk fixture with whisper tiny.en", { skip: skipReason }, () => {
  let first: Transcript | undefined;
  let firstSpy: ReturnType<typeof spy> | undefined;

  // One shared transcription of the whole fixture (each test below reads it; none depends on another test having run).
  before(async () => {
    if (fixtureInfo === undefined) return;
    firstSpy = spy(testContext({ projectDir: tmp }));
    first = await transcribe(firstSpy.ctx, mediaOf("m1", fixtureInfo, FIXTURE), opts());
  });

  test("words of every script line are found at the right time; nothing is invented in the long pause", (t) => {
    if (fixtureInfo === undefined || truth === undefined || first === undefined) return t.skip("talk fixture could not be generated (node scripts/make-fixtures.mjs --talk)");
    assert.equal(first.language, "en");
    assert.equal(first.model, MODEL);
    for (const line of truth.lines) {
      const script = canon(line.text);
      const heard = first.words.filter((w) => w.t0 >= line.t0 - 0.5 && w.t0 <= line.t1 + 0.5).flatMap((w) => canon(w.w));
      let found = 0;
      for (const x of script) {
        const i = heard.indexOf(x);
        if (i >= 0) {
          heard.splice(i, 1);
          found++;
        }
      }
      assert.ok(found / script.length >= 0.6, `scene ${line.scene} "${line.text}" (${line.t0}-${line.t1}): ${found}/${script.length} words found`);
    }
    const pause = truth.silences[2] as { t0: number; t1: number };
    assert.deepEqual(first.words.filter((w) => w.t1 > pause.t0 + 0.15 && w.t0 < pause.t1 - 0.15), [], "no words in the 3-second pause of scene 5");
    const words = first.words;
    words.forEach((w, i) => {
      assert.ok(w.t0 >= 0 && w.t1 >= w.t0 && w.t1 <= fixtureInfo!.duration, `word ${i} ${JSON.stringify(w)} inside the media`);
      if (i > 0) assert.ok((words[i - 1] as TranscriptWord).t1 <= w.t0, `word ${i} does not overlap the previous one`);
    });
    // Segments tile the words in order.
    let next = 0;
    for (const seg of first.segments) {
      assert.equal(seg.words[0], next);
      assert.ok(seg.words[1] > seg.words[0]);
      assert.equal(seg.text, words.slice(seg.words[0], seg.words[1]).map((w) => w.w).join(" "));
      next = seg.words[1];
    }
    assert.equal(next, words.length);
  });

  test("the first word of every script line is present within 0.5 s of the line's start (also after a long pause)", (t) => {
    if (truth === undefined || first === undefined) return t.skip("talk fixture could not be generated (node scripts/make-fixtures.mjs --talk)");
    const missing: string[] = [];
    for (const line of truth.lines) {
      const firstWord = canon(line.text)[0] as string;
      const near = first.words.filter((w) => w.t0 >= line.t0 - 0.5 && w.t0 <= line.t0 + 0.5).flatMap((w) => canon(w.w));
      if (!near.includes(firstWord)) missing.push(`scene ${line.scene} "${line.text}": "${firstWord}" not within 0.5 s of ${line.t0}; near: ${near.join(" ")}; all: ${first.words.filter((w) => Math.abs(w.t0 - line.t0) < 1.5).map((w) => `${w.w}@${w.t0}`).join(" ")}`);
    }
    assert.deepEqual(missing, []);
  });

  test("progress only goes forward and ends at 1; whisper runs in the scratch folder with short relative file names, short pieces sharing windows", (t) => {
    if (firstSpy === undefined) return t.skip("talk fixture missing");
    const fractions = firstSpy.progress.filter((p) => p.label === "transcribe m1").map((p) => p.fraction);
    assert.ok(fractions.length >= 2 && fractions[fractions.length - 1] === 1);
    assert.deepEqual(fractions, [...fractions].sort((a, b) => a - b));
    assert.equal(firstSpy.whisperRuns.length, 1, "one process for the whole chunk");
    const args = firstSpy.whisperRuns[0] as string[];
    const files = args.flatMap((a, i) => (args[i - 1] === "-f" ? [a] : []));
    assert.ok(files.length >= 1 && files.length < 9, `the fixture has 9 speech pieces; short ones share a window, got ${files.length} windows`);
    assert.ok(files.every((f) => f === path.basename(f) && /^c\d{4}w\d{4}\.wav$/.test(f)), files.join(","));
    assert.match(path.basename(firstSpy.cwds[0] ?? ""), /^run-\d+-[0-9a-f]+$/);
  });

  test("the transcript is stored in the analysis store under the documented parameters", async (t) => {
    if (fixtureInfo === undefined || first === undefined) return t.skip("talk fixture missing");
    const stored = await base.aive.analysis.readLatestAnalysis<Transcript>(tmp, "m1", "transcript", fixtureInfo.fingerprint);
    assert.deepEqual(stored?.data, first);
    assert.deepEqual(stored?.meta.params, { model: MODEL, language: "auto", chunkSeconds: 600, alg: ALGORITHM });
    assert.equal(ALGORITHM, 4);
    assert.match(stored?.meta.producer ?? "", /^vision-transcript@\d+\.\d+\.\d+$/);
  });

  test("60-second chunks give the same words and times as one chunk", async (t) => {
    if (fixtureInfo === undefined || first === undefined) return t.skip("talk fixture missing");
    const chunked = await transcribe(testContext({ projectDir: tmp }), mediaOf("m2", fixtureInfo, FIXTURE), opts({ chunkSeconds: 60 }));
    const share = matchFraction(chunked.words, first.words, 0.3);
    assert.ok(share >= 0.95, `${(share * 100).toFixed(1)} % of the words match within 0.3 s`);
    assert.equal(chunked.language, first.language);
  });

  test("an aborted run keeps its finished chunks and the next run reuses them", async (t) => {
    if (fixtureInfo === undefined) return t.skip("talk fixture missing");
    const media = mediaOf("m3", fixtureInfo, FIXTURE);
    const controller = new AbortController();
    const s1 = spy(testContext({ projectDir: tmp }), { onWhisperDone: (n) => n === 1 && controller.abort() });
    await assert.rejects(transcribe(s1.ctx, media, opts({ chunkSeconds: 60, signal: controller.signal })), { code: "PROCESS_ABORTED" });
    assert.equal(s1.whisperRuns.length, 1);
    assert.equal(await base.aive.analysis.readLatestAnalysis(tmp, "m3", "transcript", fixtureInfo.fingerprint), null, "nothing stored for an unfinished run");
    const scratchRoot = path.join(await base.aive.paths.pluginDir(tmp, "vision-transcript"), "transcribe");
    const [scratch] = await readdir(scratchRoot);
    const files = await readdir(path.join(scratchRoot, scratch as string));
    assert.deepEqual(files.filter((f) => /^chunk-\d+\.json$/.test(f)), ["chunk-0000.json"]);
    assert.deepEqual(files.filter((f) => f.endsWith(".wav")), [], "audio of a finished chunk is deleted");

    const s2 = spy(testContext({ projectDir: tmp }));
    const resumed = await transcribe(s2.ctx, media, opts({ chunkSeconds: 60 }));
    assert.equal(s2.whisperRuns.length, 2, "only the two remaining chunks run");
    assert.ok(matchFraction(resumed.words, first?.words ?? resumed.words, 0.3) >= 0.95);
    assert.deepEqual(await readdir(scratchRoot), [], "scratch folder removed after success");
  });

  test("a second call comes from the store; other parameters recompute", async (t) => {
    if (fixtureInfo === undefined || first === undefined) return t.skip("talk fixture missing");
    const media = mediaOf("m1", fixtureInfo, FIXTURE);
    const s = spy(testContext({ projectDir: tmp }));
    const started = performance.now();
    const again = await transcribe(s.ctx, media, opts());
    assert.ok(performance.now() - started < 500, "served from the store");
    assert.equal(s.whisperRuns.length, 0);
    assert.deepEqual(again, first);
    // Scratch folders of other parameter sets of this media are cleaned after a success; other media's are not.
    const scratchRoot = path.join(await base.aive.paths.pluginDir(tmp, "vision-transcript"), "transcribe");
    const prefix = `${fixtureInfo.fingerprint.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}-`;
    await mkdir(path.join(scratchRoot, `${prefix}deadbeef`), { recursive: true });
    await mkdir(path.join(scratchRoot, "someone-else-12345678"), { recursive: true });
    await transcribe(s.ctx, media, opts({ chunkSeconds: 120 }));
    assert.ok(s.whisperRuns.length > 0, "another chunk length is another result");
    const left = (await readdir(scratchRoot)).sort();
    assert.deepEqual(left, ["someone-else-12345678"]);
  });

  test("auto language with a multilingual model: the longest piece detects, the rest follows", { skip: existsSync(path.join(base.aive.paths.global().models, "whisper", "ggml-base.bin")) ? false : "model base not installed" }, async (t) => {
    if (fixtureInfo === undefined) return t.skip("talk fixture missing");
    const s = spy(testContext({ projectDir: tmp }));
    const multi = await transcribe(s.ctx, mediaOf("m4", fixtureInfo, FIXTURE), opts({ model: "base" }));
    assert.equal(multi.language, "en");
    assert.equal(multi.model, "base");
    assert.ok(s.whisperRuns.every((args) => args[args.indexOf("-t") + 1] === "2"), "threads option reaches whisper-cli");
    assert.equal(s.whisperRuns.length, 2, "one run to detect, one for the other windows");
    const langOf = (args: string[]): string | undefined => args[args.indexOf("-l") + 1];
    assert.deepEqual(s.whisperRuns.map(langOf), ["auto", "en"]);
    if (first !== undefined) assert.ok(matchFraction(multi.words, first.words, 0.5) >= 0.8, "about the same words as tiny.en");
    const forced = spy(testContext({ projectDir: tmp }));
    await transcribe(forced.ctx, mediaOf("m5", fixtureInfo, FIXTURE), opts({ model: "base", language: "en", chunkSeconds: 120 }));
    assert.ok(forced.whisperRuns.every((args) => args[args.indexOf("-l") + 1] === "en"), "a configured language is passed to every run");
  });

  test("the GPU build is optional: without it the CPU one runs and one line says so", async () => {
    const video = await makeTestVideo({ seconds: 2 });
    const info = await base.aive.media.probe(video);
    const s = spy(testContext({ projectDir: tmp, settings: { "transcript.gpu": true } }));
    const aive = { ...s.ctx.aive, tool: (name: string) => (name === "whisper-cli-metal" ? path.join(tmp, "no-such-dir", "whisper-cli-metal") : s.ctx.aive.tool(name)) };
    await transcribe({ ...s.ctx, aive }, mediaOf("gpu", info, video), opts());
    assert.deepEqual(s.logs.filter((l) => l.includes("GPU build")), ["GPU build not installed (run scripts/dev-setup.sh with AIVE_WHISPER_METAL=1); using CPU"]);
  });

  test("a GPU build that exits with an error falls back to the CPU one, saying so", async () => {
    const video = await makeTestVideo({ seconds: 2 });
    const info = await base.aive.media.probe(video);
    const s = spy(testContext({ projectDir: tmp, settings: { "transcript.gpu": true } }));
    // node as the "GPU build": it starts, rejects whisper's arguments and exits non-zero
    const aive = { ...s.ctx.aive, tool: (name: string) => (name === "whisper-cli-metal" ? process.execPath : s.ctx.aive.tool(name)) };
    const t = await transcribe({ ...s.ctx, aive }, mediaOf("gpu2", info, video), opts());
    assert.equal(t.model, MODEL);
    assert.equal(s.logs.filter((l) => /^GPU build failed \(exit \d+\); using CPU$/.test(l)).length, 1, s.logs.join("|"));
    assert.equal(s.whisperRuns.length, 1, "the failed GPU run is not whisper-cli; the CPU one ran once");
  });

  test("a doubtful language detection tries the next window", { skip: existsSync(path.join(base.aive.paths.global().models, "whisper", "ggml-base.bin")) ? false : "model base not installed" }, async (t) => {
    if (fixtureInfo === undefined) return t.skip("talk fixture missing");
    // the first "auto" run reports a shaky guess (p = 0.2): the second-longest window must try again
    const s = spy(testContext({ projectDir: tmp }), { stderr: (line, run) => (run === 1 ? line.replace(/\(p = [\d.]+\)/, "(p = 0.2)") : line) });
    const tr = await transcribe(s.ctx, mediaOf("m6", fixtureInfo, FIXTURE), opts({ model: "base" }));
    const langs = s.whisperRuns.map((args) => args[args.indexOf("-l") + 1]);
    assert.deepEqual(langs.slice(0, 2), ["auto", "auto"]);
    assert.ok(langs.slice(2).every((l) => l === "en"));
    assert.equal(tr.language, "en");
  });

  test("a missing whisper-cli is reported as TOOL_NOT_FOUND", async () => {
    const video = await makeTestVideo({ seconds: 2 });
    const info = await base.aive.media.probe(video);
    const ctx = testContext({ projectDir: tmp });
    const aive = { ...ctx.aive, tool: () => path.join(tmp, "no-such-dir", "whisper-cli") };
    await assert.rejects(transcribe({ ...ctx, aive }, mediaOf("notool", info, video), opts()), { code: "TOOL_NOT_FOUND" });
  });
});

describe("without whisper", () => {
  test("a video without audio gives an empty transcript (language none) and is cached", async () => {
    const video = await makeTestVideo({ seconds: 2, audio: false });
    const info = await base.aive.media.probe(video);
    const s = spy(testContext({ projectDir: tmp }));
    const t = await transcribe(s.ctx, mediaOf("mute", info, video), opts());
    assert.deepEqual(t, { language: "none", model: MODEL, words: [], segments: [] });
    assert.equal(s.whisperRuns.length, 0);
    assert.deepEqual((await base.aive.analysis.readLatestAnalysis(tmp, "mute", "transcript", info.fingerprint))?.data, t);
  });

  test("changing the model invalidates the stored transcript", async () => {
    const video = await makeTestVideo({ seconds: 2, audio: false });
    const info = await base.aive.media.probe(video);
    const media = mediaOf("mute2", info, video);
    const ctx = testContext({ projectDir: tmp });
    await transcribe(ctx, media, opts({ model: "tiny.en" }));
    const key = { fingerprint: info.fingerprint, params: { model: "tiny.en", language: "auto", chunkSeconds: 600, alg: ALGORITHM } };
    assert.notEqual(await base.aive.analysis.readAnalysis(tmp, "mute2", "transcript", key), null);
    assert.equal(await base.aive.analysis.readAnalysis(tmp, "mute2", "transcript", { ...key, params: { ...key.params, model: "base" } }), null);
    await transcribe(ctx, media, opts({ model: "base" }));
    const latest = await base.aive.analysis.readLatestAnalysis<Transcript>(tmp, "mute2", "transcript", info.fingerprint);
    assert.equal(latest?.meta.params?.["model"], "base");
    assert.equal(latest?.data.model, "base");
  });

  test("a model that is not installed is MODEL_NOT_FOUND with a hint how to get it", async () => {
    const video = await makeTestVideo({ seconds: 2 });
    const info = await base.aive.media.probe(video);
    await assert.rejects(transcribe(testContext({ projectDir: tmp }), mediaOf("nomodel", info, video), opts({ model: "no-such-model" })), (err: { code?: string; hint?: string }) => {
      assert.equal(err.code, "MODEL_NOT_FOUND");
      assert.match(err.hint ?? "", /node scripts\/fetch-models\.mjs --models no-such-model/);
      assert.match(err.hint ?? "", /aive doctor/);
      return true;
    });
  });

  test("bad parameters are rejected before any work", async () => {
    const video = await makeTestVideo({ seconds: 2 });
    const info = await base.aive.media.probe(video);
    const ctx = testContext({ projectDir: tmp });
    await assert.rejects(transcribe(ctx, mediaOf("bad", info, video), opts({ model: "../evil" })), { code: "TRANSCRIBE_BAD_PARAMS" });
    await assert.rejects(transcribe(ctx, mediaOf("bad", info, video), opts({ chunkSeconds: 3 })), { code: "TRANSCRIBE_BAD_PARAMS" });
  });

  test("chunk audio is aligned to container time, also when the audio stream starts late and is not 16 kHz", async () => {
    const file = path.join(tmp, "late-audio.mp4");
    const ctx = testContext({ projectDir: tmp });
    // 6 s of video from 0; audio (44.1 kHz) starts 0.5 s late and has a 0.1 s beep at audio time 2.0 (container time about 2.5)
    await ctx.aive.ffmpeg.run(["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:r=10:d=6", "-itsoffset", "0.5", "-f", "lavfi", "-i", "aevalsrc=if(between(t\\,2\\,2.1)\\,0.8*sin(2*PI*1000*t)\\,0):s=44100:d=5",
      "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", file]);
    const info = await ctx.aive.media.probe(file);
    const onset = async (from: number, to: number): Promise<number> => {
      const out = path.join(tmp, `late-${from}.wav`);
      await ctx.aive.ffmpeg.run(extractArgs(file, info, { from, to, own0: from, own1: to }, out));
      const pcm = parseWav(await readFile(out));
      assert.equal(pcm.samples.length, Math.round((to - from) * 16000), "exact length");
      return from + (pcm.samples.findIndex((v) => Math.abs(v) > 3000) / 16000);
    };
    const whole = await onset(0, 5);
    assert.ok(Math.abs(whole - 2.5) < 0.05, `beep at container time 2.5, found ${whole}`);
    assert.ok(Math.abs((await onset(1, 5)) - whole) < 0.002);
    assert.ok(Math.abs((await onset(2, 5.5)) - whole) < 0.002);
    assert.equal(planChunks(6, 600).length, 1);
  });
});
