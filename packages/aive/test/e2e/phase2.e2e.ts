/**
 * Phase 2 acceptance test (PLAN.md): "Claude can describe and cut a video by content ('remove the part where I look at
 * my phone')". Drives the real CLI as a subprocess, as Claude and the vision subagent would (everything with `--json`):
 * import indexes the 3-minute talk fixture (whisper tiny.en, 2 threads), the shot descriptions are written from the
 * fixture's truth file instead of by a model, then `vision find "phone"` -> its cut command -> `vision verify --cuts` ->
 * render, and finally speech search, silence detection, the text timeline, history and undo. The pictures are checked
 * against the scene colours measured from the source, the speech against the script, the render with ffprobe/ffmpeg.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decodePng } from "../../src/compositor/png.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "../cli/cli-helpers.ts";
import { ffprobeJson } from "./phase1-helpers.ts";
import { colourDistance, nearestScene, regionMean, sampleColours, sceneColours, splitCommand } from "./phase2-helpers.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH_FILE = join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const MODEL = join(process.env["AIVE_HOME"] ?? join(ROOT, ".dev", "aive-home"), "models", "whisper", "ggml-tiny.en.bin");
const FPS = 30;
const FRAME = 1 / FPS;

interface Truth {
  duration: number;
  scenes: { n: number; t0: number; t1: number; title: string; description: string }[];
  lines: { scene: number; t0: number; t1: number; text: string }[];
  silences: { t0: number; t1: number }[];
  phoneScene: number;
}
interface Word { w: string; t0: number; t1: number }
interface Seg { t0: number; t1: number; text: string; words?: Word[] }
interface Sheet { path: string; tokens: number; width: number; height: number; cells: { t: number; label: string; clip?: string; cut?: number; role?: string }[] }
interface IndexData { media: { shots: { n: number; t0: number; t1: number }[]; sheets: { path: string; tokens: number; shots: number[] }[]; words: number; transcript: { model: string; language: string; words: number } | null; warnings: string[] }[] }
interface FindData { total: number; candidates: { kind: string; shot?: number; source: [number, number]; timeline: [number, number][]; clips: string[]; text: string; cut?: string | null }[] }
interface VerifyData { cuts: { n: number; time: number; before: string; after: string; frame: number; seamless: boolean }[]; sheets: Sheet[] }
interface SearchData { total: number; hits: { source: [number, number]; matched: string; inEdit: boolean; timeline: { clip: string; from: number; to: number }[] }[] }
interface SilenceData {
  cuts: { t0: number; t1: number; kind: string; source: [number, number]; text?: string }[];
  count: number; silences: number; fillers: number; seconds: number; dryRun?: boolean; changed?: boolean;
  timelineSeconds: { before: number; after: number };
}
interface TimelineData { version: number; duration: number; clips: { clip: string; timeline: [number, number]; source: [number, number]; pictures: { text: string; shot?: number }[]; said: { text: string }[] | null }[] }

/** Lower case letters and digits only (the OS voice and Whisper disagree about punctuation). */
const norm = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']/g, "");
const NUMBER_WORDS: Record<string, string> = { "1": "one", "2": "two", "3": "three", "30": "thirty" };
/** Words in a canonical form, so "30%" and "thirty percent", "3-step" and "three-step" compare equal. */
const canon = (text: string): string[] =>
  text.toLowerCase().replace(/%/g, " percent").replace(/-/g, " ").split(/\s+/).map(norm).filter((x) => x !== "").map((x) => NUMBER_WORDS[x] ?? x);

/** Runs the fixture generator for the talk only; it skips quickly when the files exist. */
function makeTalkFixture(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "scripts", "make-fixtures.mjs"), "--talk"], { cwd: ROOT, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`make-fixtures --talk exited with ${code}`))));
  });
}

describe("Phase 2 acceptance: describe and cut the talk by content", { timeout: 6 * 60_000 }, () => {
  let sb: Sandbox;
  let dir: string;
  let truth: Truth;
  let refs: [number, number, number][] = [];
  const timings: [string, number][] = [];
  const phone = (): Truth["scenes"][number] => truth.scenes.find((s) => s.n === truth.phoneScene)!;
  /** What the phone cut produced, carried from step to step. */
  const state: { cut: string; removed: [number, number]; removedLen: number; render?: string; findRange?: [number, number] } = { cut: "", removed: [0, 0], removedLen: 0 };

  const cli = (args: string[]) => runCli(sb, args, dir);
  async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try { return await fn(); } finally { timings.push([label, (performance.now() - t0) / 1000]); }
  }
  /** Runs a CLI command with `--json`, asserts success and returns its data. */
  async function json<T = Record<string, unknown>>(args: string[], label = args.slice(0, 2).join(" ")): Promise<T> {
    const r = await timed(label, () => cli([...args, "--json"]));
    assert.equal(r.code, 0, `aive ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
    return jsonData(r) as T;
  }
  const seconds = (label: string): string => (timings.find(([l]) => l === label)?.[1] ?? NaN).toFixed(2);

  before(async () => {
    if (!existsSync(FIXTURE) || !existsSync(TRUTH_FILE)) await makeTalkFixture();
    assert.ok(existsSync(MODEL), `whisper model missing: ${MODEL} (node scripts/fetch-models.mjs --models tiny.en)`);
    truth = JSON.parse(await readFile(TRUTH_FILE, "utf8")) as Truth;
    sb = await makeSandbox();
    // The dev model store is shared read-only: link the model into the sandbox's AIVE_HOME (copy where links are not allowed).
    const models = join(sb.home, "models", "whisper");
    await mkdir(models, { recursive: true });
    try { await symlink(MODEL, join(models, "ggml-tiny.en.bin")); } catch { await copyFile(MODEL, join(models, "ggml-tiny.en.bin")); }
    dir = join(sb.work, "talk");
    refs = await sceneColours(FIXTURE, truth.scenes, FPS);
  });
  after(async () => {
    await removeSandbox(sb);
  });

  it("1. new, settings (tiny.en, 2 threads), import --no-proxy: the import hook indexes the talk", async (t) => {
    assert.equal((await runCli(sb, ["new", "talk", "--json"])).code, 0);
    for (const [key, value] of [["transcript.model", "tiny.en"], ["plugins.vision-transcript.threads", "2"]] as const) {
      assert.equal((await cli(["settings", "set", key, value])).code, 0, key);
    }
    const data = await json<{ imported: { id: string; duration: number }[]; hooks?: unknown; warnings?: unknown }>(["import", FIXTURE, "--no-proxy"], "import");
    assert.equal(data.imported[0]!.id, "m1");
    assert.ok(Math.abs(data.imported[0]!.duration - truth.duration) <= 0.1);
    t.diagnostic(`import (incl. index hook: shots, transcript, sheets): ${seconds("import")} s; result keys ${Object.keys(data).join(",")}; hooks ${JSON.stringify(data.hooks)}`);
    const warnings = JSON.stringify(data.warnings ?? data.hooks ?? "");
    assert.doesNotMatch(warnings, /fail|error|warning/i, `import hooks must be clean: ${warnings}`);
    const status = await json<{ media: { transcript: { state: string; model?: string }; shots: { state: string; count: number }; sheets: { state: string; count: number; tokens: number } }[] }>(["vision", "status"]);
    const m = status.media[0]!;
    assert.deepEqual([m.transcript.state, m.transcript.model, m.shots.state, m.shots.count, m.sheets.state], ["fresh", "tiny.en", "fresh", 6, "fresh"]);
  });

  it("2. the index matches the truth: 6 shots at the scene cuts, every script line heard at its time, nothing in the pause, sheets with token counts", async (t) => {
    const idx = (await json<IndexData>(["vision", "index", "m1"], "vision index (cached)")).media[0]!;
    t.diagnostic(`cached re-index: ${seconds("vision index (cached)")} s`);
    // shots
    assert.equal(idx.shots.length, truth.scenes.length);
    const shotDiffs = idx.shots.map((s, i) => Math.abs(s.t0 - truth.scenes[i]!.t0));
    assert.ok(shotDiffs.every((d) => d <= FRAME + 1e-6), `shot starts off by ${shotDiffs.map((d) => d.toFixed(3))} s (limit one frame)`);
    assert.ok(Math.abs(idx.shots.at(-1)!.t1 - truth.duration) <= FRAME + 1e-6);
    t.diagnostic(`shot starts ${idx.shots.map((s) => s.t0.toFixed(3)).join(", ")} (truth ${truth.scenes.map((s) => s.t0).join(", ")})`);
    // transcript words
    const tr = (await json<{ media: { segments: Seg[] }[] }>(["transcript", "m1", "--words"], "transcript --words")).media[0]!;
    const words = tr.segments.flatMap((s) => s.words ?? []);
    assert.ok(words.length > 100, `${words.length} words`);
    const found: string[] = [];
    for (const line of truth.lines) {
      const script = canon(line.text);
      const heard = words.filter((w) => w.t0 >= line.t0 - 0.5 && w.t0 <= line.t1 + 0.5).flatMap((w) => canon(w.w));
      let hit = 0;
      for (const x of script) {
        const i = heard.indexOf(x);
        if (i >= 0) { heard.splice(i, 1); hit++; }
      }
      found.push(`${hit}/${script.length}`);
      assert.ok(hit / script.length >= 0.6, `scene ${line.scene} "${line.text}" (${line.t0}-${line.t1}): ${hit}/${script.length} words found`);
    }
    t.diagnostic(`script words found per line: ${found.join(" ")}`);
    const pause = truth.silences[2]!;
    assert.deepEqual(words.filter((w) => w.t1 > pause.t0 + 0.15 && w.t0 < pause.t1 - 0.15), [], "no words inside the 3-second pause");
    // sheets
    assert.ok(idx.sheets.length >= 1);
    for (const sh of idx.sheets) {
      assert.ok(existsSync(sh.path), sh.path);
      assert.ok(sh.tokens > 0, `sheet tokens ${sh.tokens}`);
      assert.ok((await stat(sh.path)).size > 1000);
    }
    const show = await json<{ text: string; sheets: { path: string; tokens: number }[] }>(["vision", "show", "m1"]);
    assert.match(show.text, /Shots: 6/);
    assert.ok(show.sheets.length === idx.sheets.length && show.sheets.every((s) => s.tokens > 0));
  });

  it("3. the vision subagent's job, done from the truth: describe all 6 shots from a file; show has them", async () => {
    const file = join(sb.root, "descriptions.json");
    await writeFile(file, JSON.stringify(truth.scenes.map((s) => ({ shot: s.n, text: s.description }))));
    const d = await json<{ describedShots: number; shots: number }>(["vision", "describe", "m1", "--from-file", file], "vision describe");
    assert.deepEqual([d.describedShots, d.shots], [6, 6]);
    const show = await json<{ text: string }>(["vision", "show", "m1"]);
    for (const s of truth.scenes) assert.ok(show.text.includes(s.description), `show lacks the description of scene ${s.n}`);
    const status = await json<{ media: { described: { done: number; total: number } }[] }>(["vision", "status"]);
    assert.deepEqual(status.media[0]!.described, { done: 6, total: 6 });
  });

  it("4. rough cut of the whole talk, then find 'phone' -> its cut command -> verify --cuts -> render: the phone scene is gone", async (t) => {
    const ph = phone();
    await json(["cut", "rough", "m1", `0-${truth.duration}`, "--why", "the whole talk"], "cut rough");
    // find: the phone scene is the top candidate, with a timeline range of about its truth range
    const found = await json<FindData>(["vision", "find", "phone"], "vision find");
    t.diagnostic(`find "phone": ${JSON.stringify(found.candidates.map((c) => ({ kind: c.kind, shot: c.shot, source: c.source, timeline: c.timeline, cut: c.cut })))}`);
    const top = found.candidates[0]!;
    assert.deepEqual([top.kind, top.shot], ["picture", ph.n]);
    assert.ok(Math.abs(top.source[0] - ph.t0) <= 0.1 && Math.abs(top.source[1] - ph.t1) <= 0.1, `source ${top.source}`);
    assert.equal(top.timeline.length, 1);
    const [a, b] = top.timeline[0]!;
    assert.ok(Math.abs(a - ph.t0) <= 0.1 && Math.abs(b - ph.t1) <= 0.1, `timeline ${top.timeline}`);
    assert.ok(top.cut, "the candidate carries a cut command");
    state.findRange = [a, b];
    state.removed = [a, b];
    state.removedLen = b - a;

    // run the suggested command exactly as printed
    const args = splitCommand(top.cut!);
    assert.deepEqual(args.slice(0, 3), ["aive", "cut", "delete"]);
    state.cut = top.cut!;
    const cut = await json<{ changed?: boolean; version?: number }>(args.slice(1), "cut delete (from find)");
    assert.equal(cut.changed, true);

    // verify --cuts: the picture after the cut is the next scene, the one before it the previous scene
    const v = await json<VerifyData>(["vision", "verify", "--cuts"], "vision verify");
    t.diagnostic(`verify --cuts: ${JSON.stringify(v.cuts)}; sheet tokens ${v.sheets.map((s) => s.tokens)}`);
    assert.equal(v.cuts.length, 1);
    assert.ok(Math.abs(v.cuts[0]!.time - a) <= 0.1, `the cut is at timeline ${v.cuts[0]!.time}`);
    const sheet = v.sheets[0]!;
    const png = decodePng(await readFile(sheet.path));
    const rows = Math.ceil(sheet.cells.length / 4);
    const cw = (png.width - 4) / 4 - 4;
    const ch = Math.round((cw * 9) / 16);
    const titleH = png.height - 4 - rows * (ch + 4);
    assert.ok(titleH > 0 && titleH < 80, `title bar ${titleH} px (sheet ${png.width}x${png.height})`);
    const cellColour = (col: number): [number, number, number] => {
      const x0 = 4 + col * (cw + 4);
      const y0 = titleH + 4;
      const crop = new Uint8Array(Math.floor(cw) * ch * 4);
      for (let y = 0; y < ch; y++) for (let x = 0; x < Math.floor(cw); x++) for (let k = 0; k < 4; k++) crop[(y * Math.floor(cw) + x) * 4 + k] = png.data[((y0 + y) * png.width + x0 + x) * 4 + k]!;
      return regionMean(crop, Math.floor(cw), ch, 4);
    };
    const roles = Object.fromEntries(sheet.cells.map((c, i) => [c.role ?? String(i), i]));
    const before = nearestScene(cellColour(roles["before"] ?? 1), refs);
    const after = nearestScene(cellColour(roles["after"] ?? 2), refs);
    t.diagnostic(`verify cells: before frame -> scene ${before.scene} (distances ${before.distances.map((d) => d.toFixed(0))}), after frame -> scene ${after.scene} (distances ${after.distances.map((d) => d.toFixed(0))})`);
    assert.equal(before.scene, ph.n - 1, "the frame before the cut shows the previous scene");
    assert.equal(after.scene, ph.n + 1, "the frame after the cut shows the next scene");

    // render: no frame of the phone scene, shorter by the scene's length
    const r = await json<{ output: string; frames: number; duration?: number }>(["render"], "render");
    state.render = r.output;
    t.diagnostic(`render: ${seconds("render")} s, ${r.frames} frames`);
    const probe = await ffprobeJson<{ streams: Record<string, string>[]; format: { duration: string } }>(["-count_frames", "-show_entries", "stream=codec_type,nb_read_frames,duration:format=duration", r.output]);
    const video = probe.streams.find((s) => s["codec_type"] === "video")!;
    const expectedFrames = Math.round((truth.duration - (ph.t1 - ph.t0)) * FPS);
    assert.ok(Math.abs(Number(video["nb_read_frames"]) - expectedFrames) <= 1, `${video["nb_read_frames"]} frames, expected ${expectedFrames} (truth length ${ph.t1 - ph.t0} s removed)`);
    assert.ok(Math.abs(Number(probe.format.duration) - (truth.duration - (ph.t1 - ph.t0))) <= 2 * FRAME, `container ${probe.format.duration} s`);
    const samples = await sampleColours(r.output, 2);
    assert.ok(samples.length >= 2 * (truth.duration - (ph.t1 - ph.t0)) - 1, `${samples.length} sampled frames`);
    const cutT = ph.t0; // the old position: where the phone scene started, which is where the next scene starts now
    const lines: string[] = [];
    samples.forEach((colour, k) => {
      const tl = k / 2;
      const src = tl < cutT ? tl : tl + (ph.t1 - ph.t0);
      const { scene, distances } = nearestScene(colour, refs);
      assert.notEqual(scene, ph.n, `timeline ${tl} s shows the phone scene (distances ${distances.map((d) => d.toFixed(0))})`);
      // Scenes 1 and 6 share a background, so the colour is compared with the expected scenes' references, not the scene number.
      const allowed = truth.scenes.filter((s) => s.n !== ph.n && src >= s.t0 - 0.25 && src <= s.t1 + 0.25).map((s) => s.n);
      const near = Math.min(...allowed.map((n) => colourDistance(colour, refs[n - 1]!)));
      assert.ok(near < 40 && near < distances[ph.n - 1]!, `timeline ${tl} s (source ${src}): scene ${scene}, distance ${near.toFixed(0)} to the expected ${allowed}`);
      if (tl >= cutT - 2 && tl <= cutT + 2) lines.push(`${tl}s->scene ${scene}`);
    });
    t.diagnostic(`render around the cut (${cutT} s): ${lines.join(" ")}`);
    const orange = colourDistance(refs[ph.n - 1]!, refs[ph.n]!);
    assert.ok(orange > 40, `the phone scene and the next one differ clearly (${orange.toFixed(0)})`);
  });

  it("5. speech: 'one second' was in the removed scene; a phrase from a later scene is found, shifted by the removed length", async (t) => {
    const gone = await json<SearchData>(["transcript", "search", "one second", "--timeline"], "transcript search (gone)");
    assert.equal(gone.hits.length, 0);
    const any = await json<SearchData>(["transcript", "search", "one second"], "transcript search (source)");
    assert.ok(any.total >= 1 && any.hits.every((h) => !h.inEdit), "it is still in the source, but no longer in the edit");
    const line = truth.lines.find((l) => l.scene === 6 && /thanks/i.test(l.text))!;
    const kept = await json<SearchData>(["transcript", "search", "thanks for watching", "--timeline"], "transcript search (kept)");
    assert.ok(kept.hits.length >= 1, JSON.stringify(kept));
    const h = kept.hits[0]!;
    assert.ok(Math.abs(h.source[0] - line.t0) <= 0.6, `source ${h.source} vs script ${line.t0}`);
    assert.ok(Math.abs(h.timeline[0]!.from - (h.source[0] - state.removedLen)) <= 2 * FRAME, `timeline ${h.timeline[0]!.from} vs source ${h.source[0]} - ${state.removedLen}`);
    t.diagnostic(`"thanks for watching": source ${h.source}, timeline ${h.timeline[0]!.from.toFixed(3)}-${h.timeline[0]!.to.toFixed(3)} (shift ${(h.source[0] - h.timeline[0]!.from).toFixed(3)} s)`);
  });

  let silenceDetect: SilenceData;
  it("6. silence: detect lists the long pause of scene 5 in timeline time; cut --dry-run agrees and changes nothing", async (t) => {
    silenceDetect = await json<SilenceData>(["silence", "detect"], "silence detect");
    t.diagnostic(`silence detect: ${silenceDetect.count} cuts, ${silenceDetect.seconds.toFixed(2)} s; ${silenceDetect.cuts.map((c) => `${c.t0.toFixed(2)}-${c.t1.toFixed(2)}`).join(" ")}`);
    const pause = truth.silences[2]!;
    const mine = silenceDetect.cuts.filter((c) => c.kind === "silence" && Math.min(c.source[1], pause.t1) - Math.max(c.source[0], pause.t0) > 2);
    assert.equal(mine.length, 1, `exactly one cut covers the scene 5 pause: ${JSON.stringify(silenceDetect.cuts)}`);
    const c = mine[0]!;
    // Other TTS voices (Windows) breathe or trail off around the pause, so the detected silence need not lie inside the truth pause: it must cover most of it, with edges within 1 s.
    const overlap = Math.min(c.source[1], pause.t1) - Math.max(c.source[0], pause.t0);
    assert.ok(overlap >= 0.75 * (pause.t1 - pause.t0), `source ${c.source} covers at least 75 % of the pause ${pause.t0}-${pause.t1} (overlap ${overlap.toFixed(2)} s)`);
    assert.ok(Math.abs(c.source[0] - pause.t0) <= 1 && Math.abs(c.source[1] - pause.t1) <= 1, `source ${c.source} has its edges within 1 s of the pause ${pause.t0}-${pause.t1}`);
    // `source` is the detected silence; the cut itself leaves --pad (0.15 s) of it on both sides, and the timeline is 30 s earlier.
    assert.ok(Math.abs(c.t0 - (c.source[0] + 0.15 - state.removedLen)) <= 3 * FRAME, `timeline ${c.t0} vs source ${c.source[0]} + pad - ${state.removedLen}`);
    assert.ok(Math.abs(c.t1 - (c.source[1] - 0.15 - state.removedLen)) <= 3 * FRAME, `timeline ${c.t1} vs source ${c.source[1]} - pad - ${state.removedLen}`);
    t.diagnostic(`scene 5 pause: truth ${pause.t0}-${pause.t1}, detected source ${c.source}, cut in the edit ${c.t0.toFixed(3)}-${c.t1.toFixed(3)}`);
    // the phone scene's own pauses (67.89-69.39, 69.99-71.99) are gone with it
    const inPhone = silenceDetect.cuts.filter((x) => x.source[0] > phone().t0 + 0.2 && x.source[1] < phone().t1 - 0.2);
    assert.deepEqual(inPhone, [], "nothing is cut from the removed scene");
    assert.ok(silenceDetect.cuts.every((x, i, all) => i === 0 || all[i - 1]!.t1 <= x.t0 + 1e-6), "cuts are ordered and do not overlap");
    assert.ok(Math.abs(silenceDetect.cuts.reduce((s, x) => s + (x.t1 - x.t0), 0) - silenceDetect.seconds) <= 0.01, "the total is the sum of the cuts");
    assert.equal(silenceDetect.count, silenceDetect.cuts.length);
    assert.ok(Math.abs(silenceDetect.timelineSeconds.before - (truth.duration - state.removedLen)) <= 2 * FRAME);

    const versionsBefore = (await json<{ versions: unknown[] }>(["history"])).versions.length;
    const dry = await json<SilenceData>(["silence", "cut", "--dry-run", "--why", "e2e dry run"], "silence cut --dry-run");
    assert.equal(dry.dryRun, true);
    assert.equal(dry.count, silenceDetect.count);
    assert.ok(Math.abs(dry.seconds - silenceDetect.seconds) <= 0.01);
    assert.ok(Math.abs(dry.timelineSeconds.before - dry.timelineSeconds.after - dry.seconds) <= dry.count * FRAME + 0.05, `${dry.timelineSeconds.before} - ${dry.timelineSeconds.after} vs ${dry.seconds}`);
    assert.equal((await json<{ versions: unknown[] }>(["history"])).versions.length, versionsBefore, "a dry run saves nothing");
  });

  it("7. the text timeline shows the edit; history has the cut with its why; undo brings the phone scene back", async (t) => {
    const ph = phone();
    const tl = await json<TimelineData>(["vision", "timeline"], "vision timeline");
    t.diagnostic(`timeline: ${tl.clips.map((c) => `${c.clip} ${c.timeline.map((x) => x.toFixed(2))} <- source ${c.source.map((x) => x.toFixed(2))}`).join(" | ")}`);
    assert.equal(tl.clips.length, 2);
    assert.ok(Math.abs(tl.duration - (truth.duration - state.removedLen)) <= 2 * FRAME);
    assert.ok(Math.abs(tl.clips[0]!.source[0]) <= 0.1 && Math.abs(tl.clips[0]!.source[1] - ph.t0) <= 0.1);
    assert.ok(Math.abs(tl.clips[1]!.source[0] - ph.t1) <= 0.1 && Math.abs(tl.clips[1]!.source[1] - truth.duration) <= 0.1);
    const described = (c: TimelineData["clips"][number]): string => c.pictures.map((p) => p.text).join("\n");
    const said = (c: TimelineData["clips"][number]): string => (c.said ?? []).map((x) => x.text).join(" ").toLowerCase();
    const first = tl.clips[0]!;
    const second = tl.clips[1]!;
    for (const s of truth.scenes.filter((x) => x.n < ph.n)) assert.ok(described(first).includes(s.description), `clip 1 lacks scene ${s.n}`);
    for (const s of truth.scenes.filter((x) => x.n > ph.n)) assert.ok(described(second).includes(s.description), `clip 2 lacks scene ${s.n}`);
    assert.ok(!(described(first) + described(second)).includes(ph.description), "the removed scene is not described in the edit");
    assert.doesNotMatch(said(first) + said(second), /one second|sorry/);
    assert.match(said(second), /thanks|watching/);

    const hist = await json<{ versions: { n: number; message: string; why?: string }[] }>(["history"]);
    const cutVersion = hist.versions.find((v) => v.why === "remove phone");
    assert.ok(cutVersion, `the phone cut is in the history with its why: ${JSON.stringify(hist.versions.slice(0, 5))}`);
    assert.match(cutVersion.message, /^(Deleted|Removed|Cut)/i);
    const undo = await json<Record<string, unknown>>(["undo"], "undo");
    t.diagnostic(`undo: ${JSON.stringify(undo)}; history top ${JSON.stringify(hist.versions.slice(0, 3))}`);
    const again = await json<FindData>(["vision", "find", "phone"], "vision find (after undo)");
    const top = again.candidates[0]!;
    assert.deepEqual([top.kind, top.shot], ["picture", ph.n]);
    assert.ok(Math.abs(top.timeline[0]![0] - ph.t0) <= 0.1 && Math.abs(top.timeline[0]![1] - ph.t1) <= 0.1, `the phone scene is back at ${top.timeline}`);
    assert.equal(top.cut, state.cut, "and the suggested command is the same");
    const back = await json<TimelineData>(["vision", "timeline"]);
    assert.equal(back.clips.length, 1);
    assert.ok(Math.abs(back.duration - truth.duration) <= 2 * FRAME);
    t.diagnostic(`step timings (s): ${timings.map(([l, s]) => `${l} ${s.toFixed(2)}`).join(", ")}; total ${timings.reduce((s, [, x]) => s + x, 0).toFixed(1)}`);
  });
});
