/** `aive import` on long sources: progress lines, saving before the proxy, stopping cleanly on SIGTERM, resuming. */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { CliContext } from "../../src/cli/commands/shared.ts";
import { importProgress } from "../../src/cli/commands/import.ts";
import type { Project } from "../../src/core/types.ts";
import { makeTestVideo } from "../helpers/media.ts";
import { BIN, cliEnv, jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

let sb: Sandbox;
before(async () => {
  sb = await makeSandbox();
});
after(() => removeSandbox(sb));

/** Command lines of all running processes (POSIX `ps`). */
async function processList(): Promise<string> {
  return (await promisify(execFile)("ps", ["-axo", "pid=,command="], { maxBuffer: 32 * 1024 * 1024 })).stdout;
}

test("importProgress: plain line per 10 % step off a terminal, once per step, none for probe", () => {
  const lines: string[] = [];
  const ctx = { log: (l: string) => lines.push(l), progress: () => assert.fail("no terminal output") } as unknown as CliContext;
  const report = importProgress(ctx, false);
  report("m1", "probe", 0);
  for (const f of [0, 0.02, 0.1, 0.13, 0.19, 0.4, 0.4, 0.99, 1]) report("m1", "proxy", f);
  report("m2", "proxy", 0.5);
  assert.deepEqual(lines, ["import m1 proxy 0%", "import m1 proxy 10%", "import m1 proxy 40%", "import m1 proxy 90%", "import m1 proxy 100%", "import m2 proxy 50%"]);
  const tty: string[] = [];
  importProgress({ log: () => assert.fail("no log lines on a terminal"), progress: (t: string | null) => tty.push(String(t)) } as unknown as CliContext, true)("m1", "proxy", 0.5);
  assert.deepEqual(tty, ["m1: proxy 50%"]);
});

test("import: progress goes to stderr as plain lines, stdout stays one JSON document with proxy state", async () => {
  const video = await makeTestVideo({ seconds: 2 });
  const dir = join(sb.work, "progress");
  assert.equal((await runCli(sb, ["new", "progress"])).code, 0);
  const r = await runCli(sb, ["import", video, "--json"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /^import m1 proxy 0%$/m);
  assert.match(r.stderr, /^import m1 proxy 100%$/m);
  assert.doesNotMatch(r.stdout, /import m1/);
  const data = jsonData(r) as { imported: Record<string, unknown>[]; versions: number[] };
  const m = data.imported[0]!;
  assert.deepEqual([m["id"], m["proxy"], m["normalized"], m["hasAudio"], m["videoCodec"], m["width"], m["height"], m["fps"]], ["m1", "done", null, true, "h264", 320, 240, 30]);
  assert.equal(typeof m["path"], "string");
  assert.ok(Math.abs((m["duration"] as number) - 2) < 0.2);
  assert.equal(data.versions.length, 2, "the entry, then the proxy");
  const skipped = await runCli(sb, ["import", video, "--no-proxy", "--json"], dir);
  assert.equal((jsonData(skipped) as { imported: { proxy: string }[] }).imported[0]!.proxy, "done", "an existing proxy is still done");
  const video2 = await makeTestVideo({ seconds: 2, width: 160, height: 120 });
  assert.equal((jsonData(await runCli(sb, ["import", video2, "--no-proxy", "--json"], dir)) as { imported: { proxy: string }[] }).imported[0]!.proxy, "skipped");
});

test("import: SIGTERM mid-proxy stops ffmpeg, leaves no .part file and an entry that a re-run completes", { skip: process.platform === "win32" }, async () => {
  // Long enough that the proxy encode is still running when we look (fast CI runners finish 8 s in well under a second).
  const video = await makeTestVideo({ seconds: 20, width: 1920, height: 1080 });
  const dir = join(sb.work, "resume");
  assert.equal((await runCli(sb, ["new", "resume"])).code, 0);

  const child = spawn(process.execPath, [BIN, "import", video, "--json"], { cwd: dir, env: cliEnv(sb), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  const started = new Promise<void>((resolve) => {
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (/import m1 proxy/.test(err)) resolve();
    });
  });
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  await started;
  const running = new RegExp(`ffmpeg.*${dir.replaceAll("\\", "\\\\").replace(/[.*+?^${}()|[\]]/g, "\\$&")}`);
  let list = await processList();
  for (let i = 0; i < 20 && !running.test(list); i++) {
    await new Promise((r) => setTimeout(r, 50));
    list = await processList();
  }
  assert.match(list, running, "ffmpeg is running the proxy");
  child.kill("SIGTERM");
  assert.equal(await closed, 1);
  assert.equal((JSON.parse(out) as { error: { code: string } }).error.code, "FFMPEG_ABORTED");
  assert.doesNotMatch(await processList(), new RegExp(dir.replace(/[.*+?^${}()|[\]]/g, "\\$&")), "no ffmpeg (or anything else) of this project survives");
  assert.deepEqual(await readdir(join(dir, ".aive", "proxies")).catch(() => []), [], "no .part file");

  const saved = JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project;
  assert.equal(saved.media["m1"]!.proxy, undefined);
  assert.ok(saved.media["m1"]!.info, "the entry was saved before the proxy");
  assert.match(((await runCli(sb, ["history"], dir)).stdout), /Imported m1 /);

  const again = await runCli(sb, ["import", video, "--json"], dir);
  assert.equal(again.code, 0, again.stderr);
  const m = (jsonData(again) as { imported: { id: string; reused: boolean; proxy: string }[] }).imported[0]!;
  assert.deepEqual([m.id, m.reused, m.proxy], ["m1", true, "done"]);
  assert.equal(((JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project).media["m1"]!.proxy), ".aive/proxies/m1.mp4");
});
