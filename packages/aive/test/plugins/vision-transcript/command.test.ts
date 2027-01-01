/**
 * `aive vision` end to end through the real CLI on the talk fixture (tiny.en, 2 threads): import indexes automatically,
 * then index / describe / status / show and their JSON. One sandbox, one Whisper run; the tests build on each other.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng } from "../../../src/compositor/png.ts";
import { loadPlugins } from "../../../src/plugins/host.ts";
import plugin, { visionCommand } from "../../../plugins/vision-transcript/index.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Run, type Sandbox } from "../../cli/cli-helpers.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const TALK = path.join(ROOT, ".dev", "fixtures", "talk-3m.mp4");
const TRUTH = path.join(ROOT, ".dev", "fixtures", "talk-3m.truth.json");
const MODEL = path.join(ROOT, ".dev", "aive-home", "models", "whisper", "ggml-tiny.en.bin");
const base = testContext();
const hasWhisper = spawnSync(base.aive.tool("whisper-cli"), ["--help"], { stdio: "ignore" }).error === undefined;
const skip = !fs.existsSync(TALK) || !fs.existsSync(TRUTH) ? "run `node scripts/make-fixtures.mjs --talk` first" : !hasWhisper || !fs.existsSync(MODEL) ? "whisper-cli or the tiny.en model is missing (scripts/dev-setup.sh, scripts/fetch-models.mjs)" : false;

interface IndexData {
  media: {
    media: string; file: string; duration: number; timeSpace: string; words: number; timeline: string; tokens: number; tokenBudget: number; warnings: string[];
    shots: { n: number; t0: number; t1: number }[];
    transcript: { model: string; language: string; words: number } | null;
    sheets: { path: string; t0: number; t1: number; shots: number[]; cells: { t: number; label: string; shot: number }[]; tokens: number; width: number; height: number }[];
    passes: { sheets: number[]; tokens: number }[];
  }[];
}
interface StatusData {
  media: { media: string; file: string; transcript: { state: string; model?: string; words?: number }; shots: { state: string; count: number }; sheets: { state: string; count: number; tokens: number }; described: { done: number; total: number } }[];
}
interface DescribeData { media: string; described: { shot: number; t0: number; t1: number; text: string; by: string }[]; describedShots: number; shots: number; timeline: string }

describe("aive vision", { skip }, () => {
  let sb: Sandbox;
  let project: string;
  const truth = JSON.parse(fs.readFileSync(TRUTH, "utf8")) as { scenes: { n: number; t0: number; t1: number }[] };
  const cli = (...args: string[]): Promise<Run> => runCli(sb, args, project);
  const json = async <T>(...args: string[]): Promise<T> => {
    const run = await cli(...args, "--json");
    assert.equal(run.code, 0, run.stderr || run.stdout);
    return jsonData(run) as T;
  };

  before(async () => {
    sb = await makeSandbox();
    // The dev model store is shared read-only: link the model into the sandbox's AIVE_HOME (copy where links are not allowed).
    const models = path.join(sb.home, "models", "whisper");
    fs.mkdirSync(models, { recursive: true });
    try {
      fs.symlinkSync(MODEL, path.join(models, "ggml-tiny.en.bin"));
    } catch {
      fs.copyFileSync(MODEL, path.join(models, "ggml-tiny.en.bin"));
    }
    for (const [key, value] of [["transcript.model", "tiny.en"], ["plugins.vision-transcript.threads", "2"]] as const) {
      assert.equal((await runCli(sb, ["settings", "set", key, value])).code, 0);
    }
    assert.equal((await runCli(sb, ["new", "p"])).code, 0);
    project = path.join(sb.work, "p");
  });
  after(() => removeSandbox(sb));

  test("import indexes automatically: shots, transcript, index sheets and timeline.md", async () => {
    const imp = await cli("import", TALK, "--no-proxy");
    assert.equal(imp.code, 0, imp.stderr);
    assert.doesNotMatch(imp.stderr, /warning/);
    const dir = path.join(project, ".aive", "vision", "m1");
    for (const f of ["shots.json", "thumbs.json", "transcript.json", "sheets.json", "timeline.md", "sheets/index-001.png", "sheets/index-002.png"]) assert.ok(fs.existsSync(path.join(dir, f)), f);
    const text = fs.readFileSync(path.join(dir, "timeline.md"), "utf8");
    assert.match(text, /^# m1 · talk-3m\.mp4 · 3:00\.0 · source time\nTranscript: tiny\.en, en · Shots: 6 · Sheets: 2 \(~[\d,]+ tokens\) · Text: ~\d+ tokens\n/);
    const blocks = text.split("\n## ").slice(1);
    assert.equal(blocks.length, 6);
    blocks.forEach((b, i) => {
      const sc = truth.scenes[i]!;
      const [, n, a, z] = /^#(\d+) · ([\d:.]+)–([\d:.]+) /.exec(b)!;
      assert.equal(Number(n), sc.n);
      const sec = (clock: string): number => clock.split(":").reduce((t, x) => t * 60 + Number(x), 0);
      assert.ok(Math.abs(sec(a!) - sc.t0) <= 0.1, `shot ${n} starts ${a}`);
      assert.ok(Math.abs(sec(z!) - sc.t1) <= 0.1, `shot ${n} ends ${z}`);
      assert.match(b, /\nPicture: \(not described yet\)\n/);
    });
    const scene3 = blocks[2]!;
    assert.match(scene3, /\nSaid: "[^\n]*\bsorry\b[^\n]*"/i, scene3);
    assert.match(scene3, /sheet 1 cells? \d+/);
  });

  test("status: transcript fresh with model and words, shots, sheets, nothing described yet", async () => {
    const d = await json<StatusData>("vision", "status");
    assert.equal(d.media.length, 1);
    const m = d.media[0]!;
    assert.equal(m.media, "m1");
    assert.deepEqual([m.transcript.state, m.transcript.model], ["fresh", "tiny.en"]);
    assert.ok(m.transcript.words! > 100, `${m.transcript.words} words`);
    assert.deepEqual([m.shots.state, m.shots.count, m.sheets.state, m.sheets.count], ["fresh", 6, "fresh", 2]);
    assert.ok(m.sheets.tokens > 0);
    assert.deepEqual(m.described, { done: 0, total: 6 });
    const human = await cli("vision", "status");
    assert.match(human.stdout, /m1  talk-3m\.mp4  3:00\.0 \(source time\)\n  transcript: fresh · tiny\.en, en, \d+ words\n  shots: fresh · 6 · sheets: fresh · 2 \(~[\d,]+ tokens\) · described 0\/6/);
  });

  test("index (cached) reports shots, words, sheets with time ranges, shots covered, tokens and passes", async () => {
    const d = await json<IndexData>("vision", "index", "m1");
    const m = d.media[0]!;
    assert.equal(m.media, "m1");
    assert.equal(m.timeSpace, "source");
    assert.equal(m.shots.length, 6);
    assert.equal(m.words, m.transcript!.words);
    assert.equal(m.sheets.length, 2);
    assert.equal(m.tokens, m.sheets.reduce((n, s) => n + s.tokens, 0));
    assert.deepEqual(m.passes, [{ sheets: [1, 2], tokens: m.tokens }]);
    assert.equal(m.tokenBudget, 20000);
    assert.equal(m.timeline, path.join(project, ".aive", "vision", "m1", "timeline.md"));
    assert.equal(m.sheets[0]!.t0, 0);
    assert.ok(m.sheets[1]!.t0 >= m.sheets[0]!.t1 - 0.1, "consecutive sheets (a cut falls between two grid frames)");
    assert.deepEqual(m.sheets[0]!.shots.slice(0, 2), [1, 2]);
    // per-cell times and shots; a sheet's range ends where the last shot it shows ends
    assert.equal(m.sheets[0]!.cells[0]!.label, "0:00.0 #1");
    assert.equal(m.sheets[0]!.cells.length + m.sheets[1]!.cells.length, m.sheets.reduce((n, sh) => n + sh.cells.length, 0));
    for (const sh of m.sheets) {
      const lastShot = m.shots.find((x) => x.n === sh.cells[sh.cells.length - 1]!.shot)!;
      assert.equal(sh.t1, Math.max(sh.cells[sh.cells.length - 1]!.t, lastShot.t1));
      assert.ok(sh.t1 > sh.cells[sh.cells.length - 1]!.t, "covers the end of the shot, not just its last thumbnail");
    }
    for (const s of m.sheets) {
      const png = decodePng(fs.readFileSync(s.path));
      assert.deepEqual([png.width, png.height], [s.width, s.height]);
      assert.equal(s.tokens, Math.ceil((s.width * s.height) / 750));
    }
    const human = await cli("vision", "index", "--all");
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /m1  talk-3m\.mp4  3:00\.0 \(source time\)\n  6 shots · \d+ words \(tiny\.en, en\) · 2 sheets \(~[\d,]+ tokens\) · 1 pass at 20,000 tokens\n  timeline: .*timeline\.md\n  sheet 1: .*index-001\.png  \(source 0:00\.0–[\d:.]+, shots 1-\d, ~[\d,]+ tokens\)/);
  });

  test("describe by shot number, by range and from a file; the timeline follows", async () => {
    const a = await json<DescribeData>("vision", "describe", "m1", "#3", "a person looking down at a phone with app icons on an orange background");
    assert.equal(a.described[0]!.shot, 3);
    assert.deepEqual([a.describedShots, a.shots], [1, 6]);
    const b = await json<DescribeData>("vision", "describe", "m1", "100-120", "a whiteboard with three numbered steps", "--by", "vision");
    assert.deepEqual(b.described.map((d) => [d.shot, d.by]), [[4, "vision"]]);
    const file = path.join(sb.root, "batch.json");
    fs.writeFileSync(file, JSON.stringify([{ shot: 1, text: "a presenter figure on a blue background" }, { t0: 40, t1: "1:00", text: "a revenue bar chart" }, { shot: 6, text: "thanks for watching card", by: "other" }]));
    const c = await json<DescribeData>("vision", "describe", "m1", "--from-file", file);
    assert.deepEqual(c.described.map((d) => [d.shot, d.by]).toSorted(), [[1, "claude"], [2, "claude"], [6, "other"]]);
    assert.deepEqual([c.describedShots, c.shots], [5, 6]);
    const text = fs.readFileSync(c.timeline, "utf8");
    assert.match(text, /## #3 [^\n]*\nPicture: a person looking down at a phone with app icons on an orange background\nSaid: /);
    assert.match(text, /## #5 [^\n]*\nPicture: \(not described yet\)\n/);
    assert.match((await cli("vision", "status")).stdout, /described 5\/6/);
    // A batch with a bad item writes nothing, whoever the authors are.
    const bad = path.join(sb.root, "bad.json");
    fs.writeFileSync(bad, JSON.stringify([{ shot: 5, text: "a teal card", by: "a" }, { shot: 5, text: "ignored", by: "b" }, { shot: 99, text: "no such shot" }]));
    const run = await cli("vision", "describe", "m1", "--from-file", bad, "--json");
    assert.equal(JSON.parse(run.stdout).error.code, "SHOT_NOT_FOUND");
    assert.match((await cli("vision", "status")).stdout, /described 5\/6/, "nothing was written");
  });

  test("show prints timeline.md and the sheet paths; JSON carries both", async () => {
    const human = await cli("vision", "show", "m1");
    assert.equal(human.code, 0, human.stderr);
    assert.ok(human.stdout.startsWith("# m1 · talk-3m.mp4 · 3:00.0 · source time\n"));
    assert.match(human.stdout, /Picture: a revenue bar chart/);
    assert.match(human.stdout, /Index sheets \(look at these images, source time\):\n  sheet 1: .*index-001\.png .*\n  sheet 2: .*index-002\.png/);
    const d = await json<{ media: string; timeSpace: string; timeline: string; text: string; sheets: { path: string; t0: number; t1: number; shots: number[]; tokens: number }[] }>("vision", "show", "talk-3m.mp4");
    assert.equal(d.media, "m1");
    assert.equal(d.text, fs.readFileSync(d.timeline, "utf8"));
    assert.equal(d.sheets.length, 2);
  });

  test("show --json has per-shot objects; --range and --shots show part of it; the file lists sheets and a footer", async () => {
    type ShotJson = { n: number; t0: number; t1: number; sheetCells: { sheet: number; first: number; last: number }[]; pictures: { t0: number; t1: number; text: string; by: string }[]; said: string | null };
    const d = await json<{ shots: ShotJson[]; sheets: { path: string }[]; text: string }>("vision", "show", "m1");
    assert.equal(d.shots.length, 6);
    const phone = d.shots[2]!;
    assert.deepEqual([phone.n, phone.pictures[0]!.by, phone.sheetCells[0]!.sheet], [3, "claude", 1]);
    assert.ok(phone.t1 > phone.t0 && /sorry/.test(phone.said ?? ""));
    assert.match(d.text, /\nSheets \(images; paths relative to the project folder\):\n  1: \.aive\/vision\/m1\/sheets\/index-001\.png · /);
    assert.match(d.text, /\nWord times: aive transcript m1 --range a-b · Closer look: aive vision zoom m1 a-b\n$/);
    const part = await json<{ shots: ShotJson[]; sheets: { path: string }[]; text: string }>("vision", "show", "m1", "--range", "1:10-1:40");
    assert.deepEqual(part.shots.map((x) => x.n), [3, 4]);
    assert.match(part.text, /\nShowing shots 3-4 of 6, source time 1:10\.0–1:40\.0\n/);
    assert.ok(part.text.length < d.text.length);
    const one = await cli("vision", "show", "m1", "--shots", "6");
    assert.match(one.stdout, /## #6 ·/);
    assert.doesNotMatch(one.stdout, /## #5 ·/);
    assert.match(one.stdout, /Text: ~\d+ tokens/);
    assert.equal(JSON.parse((await cli("vision", "show", "m1", "--shots", "9", "--json")).stdout).error.code, "NO_SHOTS_IN_RANGE");
  });

  test("a forced index with another scene threshold keeps every description on its moment", async () => {
    // Keep the transcript as it is (no second Whisper run) and merge the last shots by a high threshold.
    assert.equal((await cli("settings", "set", "transcript.enabled", "false", "--project")).code, 0);
    assert.equal((await cli("settings", "set", "vision.sceneThreshold", "30", "--project")).code, 0);
    const d = await json<IndexData>("vision", "index", "m1", "--force");
    assert.equal(d.media[0]!.shots.length, 3);
    const text = fs.readFileSync(d.media[0]!.timeline, "utf8");
    assert.match(text, /## #1 [^\n]*\nPicture: a presenter figure on a blue background/);
    assert.match(text, /## #2 [^\n]*\nPicture: a revenue bar chart/);
    assert.match(text, /## #3 [^\n]*\nPicture: [^\n]*\nSaid: "[^\n]*sorry/i, "transcript kept and regrouped into the new shots");
    const st = (await json<StatusData>("vision", "status")).media[0]!;
    assert.deepEqual([st.transcript.state, st.shots.count, st.described.total], ["fresh", 3, 3]);
  });

  test("usage errors: unknown subcommand and media, bad shot, help", async () => {
    const bad = await cli("vision", "idnex", "--json");
    assert.equal(bad.code, 1);
    const err = JSON.parse(bad.stdout) as { ok: boolean; error: { code: string; message: string; details: { didYouMean?: string } } };
    assert.equal(err.error.code, "UNKNOWN_SUBCOMMAND");
    assert.equal(err.error.details.didYouMean, "index");
    const media = JSON.parse((await cli("vision", "show", "m2", "--json")).stdout) as { error: { code: string; message: string } };
    assert.equal(media.error.code, "MEDIA_NOT_FOUND");
    assert.match(media.error.message, /Did you mean `m1`/);
    const shot = JSON.parse((await cli("vision", "describe", "m1", "#9", "x", "--json")).stdout) as { error: { code: string } };
    assert.equal(shot.error.code, "SHOT_NOT_FOUND");
    const help = await cli("vision", "help");
    assert.equal(help.code, 0);
    assert.match(help.stdout, /aive vision index \[<media>… \| --all\] \[--force\]/);
    assert.match((await cli("vision")).stdout, /aive vision show <media>/);
  });
  test("import --json reports TRANSCRIBE_FAILED when the model is missing, and the index is complete with the reason in timeline.md", async () => {
    assert.equal((await runCli(sb, ["new", "q"])).code, 0);
    const q = path.join(sb.work, "q");
    assert.equal((await runCli(sb, ["settings", "set", "transcript.model", "base", "--project"], q)).code, 0); // not installed in this sandbox
    const SHORT = path.join(ROOT, ".dev", "fixtures", "short-20s.mp4");
    const imp = await runCli(sb, ["import", SHORT, "--no-proxy", "--json"], q);
    assert.equal(imp.code, 0, imp.stderr);
    const hooks = (jsonData(imp) as { hooks: { plugin: string; media: string; ok: boolean; error?: string }[] }).hooks.filter((h) => h.plugin === "vision-transcript");
    assert.deepEqual(hooks.map((h) => [h.media, h.ok]), [["m1", false]]);
    assert.match(hooks[0]!.error ?? "", /transcript of m1 could not be made/);
    assert.match(imp.stderr, /TRANSCRIBE|transcript of m1 could not be made/);
    assert.match(imp.stderr, /transcript\.enabled false/);
    const show = await runCli(sb, ["vision", "show", "m1"], q);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /Transcript: failed \(Whisper model 'base' is not installed/);
    assert.match(show.stdout, /## #1 ·/);
  });

  test("audio-only media: import indexes them, status, show and index work, describe says there is no picture", async () => {
    assert.equal((await runCli(sb, ["new", "r"])).code, 0);
    const r = path.join(sb.work, "r");
    assert.equal((await runCli(sb, ["settings", "set", "transcript.enabled", "false", "--project"], r)).code, 0);
    const wav = path.join(sb.root, "tone.wav");
    await base.aive.ffmpeg.run(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", wav]);
    const imp = await runCli(sb, ["import", wav, "--no-proxy"], r);
    assert.equal(imp.code, 0, imp.stderr);
    assert.doesNotMatch(imp.stderr, /warning/);
    const st = jsonData(await runCli(sb, ["vision", "status", "--json"], r)) as StatusData;
    assert.deepEqual([st.media[0]!.shots.state, st.media[0]!.shots.count, st.media[0]!.sheets.count], ["fresh", 0, 0]);
    const show = await runCli(sb, ["vision", "show", "m1"], r);
    assert.equal(show.code, 0, show.stderr);
    assert.match(show.stdout, /Shots: 0 · Sheets: 0/);
    assert.match(show.stdout, /No picture \(audio only\)/);
    const idx = jsonData(await runCli(sb, ["vision", "index", "m1", "--json"], r)) as IndexData;
    assert.deepEqual([idx.media[0]!.shots.length, idx.media[0]!.sheets.length], [0, 0]);
    const d = JSON.parse((await runCli(sb, ["vision", "describe", "m1", "#1", "x", "--json"], r)).stdout) as { error: { code: string } };
    assert.equal(d.error.code, "NO_PICTURE");
  });
});

describe("plugin wiring", () => {
  test("exports exactly the hooks the manifest declares and the plugin loads enabled with its setting", async () => {
    const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../../plugins/vision-transcript/aive-plugin.json", import.meta.url)), "utf8")) as { hooks: string[]; main: string };
    assert.deepEqual(manifest.hooks.toSorted(), Object.keys(plugin).toSorted());
    assert.equal(manifest.main, "index.ts");
    const host = await loadPlugins({ enabled: ["vision-transcript"] });
    assert.equal(host.get("vision-transcript")?.state, "enabled", JSON.stringify(host.get("vision-transcript")));
    assert.ok(host.commands().some((c) => c.name === "vision"));
    assert.ok(host.importHooks().some((h) => h.plugin === "vision-transcript"));
    assert.deepEqual(host.settingDefs().map((d) => d.key).filter((k) => k.startsWith("plugins.vision-transcript.")), ["plugins.vision-transcript.threads"]);
  });

  test("commands need a project", async () => {
    await assert.rejects(visionCommand.run(["status"], testContext()), (e: Error & { code?: string }) => e.code === "PROJECT_NOT_FOUND");
  });
});
