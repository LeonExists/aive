/**
 * The index lock: a second `vision index` / import hook says "indexing in progress (transcript 40%)" instead of starting
 * a second run, `vision status` shows it, and a lock whose process is gone is taken over. A held lock is simulated by
 * writing the lock file with this process's pid.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile, mkdir, utimes } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { analysisDir } from "../../../src/core/analysis.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import { newProject } from "../../../src/core/scaffold.ts";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import { indexMedia, type IndexMedia } from "../../../plugins/vision-transcript/indexer.ts";
import { importHook, visionCommand } from "../../../plugins/vision-transcript/index.ts";
import { acquireLock, LOCK_FILE, lockText, readLock, type LockInfo } from "../../../plugins/vision-transcript/lock.ts";
import { makeTempDir, makeTestVideo } from "../../helpers/media.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";

let root: string;
let dir: string;
let lockDir: string;
let media: IndexMedia;
const ctx = (): PluginContext => testContext({ projectDir: dir, settings: { "transcript.enabled": false, "plugins.vision-transcript.threads": 2 } });
const lockFile = (): string => path.join(lockDir, LOCK_FILE);
const holder = (o: Partial<LockInfo> = {}): LockInfo => ({ pid: process.pid, startedAt: "2027-01-01T10:00:00.000Z", stage: "transcript", progress: 0.4, ...o });
const hold = async (o: Partial<LockInfo> = {}): Promise<void> => {
  await mkdir(lockDir, { recursive: true });
  await writeFile(lockFile(), JSON.stringify(holder(o)));
};
/** The pid of a process that has exited. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

beforeEach(async () => {
  root = await makeTempDir("aive-lock-");
  dir = await newProject(root, "p");
  const file = await makeTestVideo({ seconds: 2 });
  const info = await testContext().aive.media.probe(file);
  const p = await readProject(dir);
  p.media["m1"] = { path: file, info };
  await writeProject(dir, p);
  lockDir = analysisDir(dir, "m1");
  media = { id: "m1", file, ref: p.media["m1"], projectDir: dir };
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("lock file", () => {
  test("acquire writes pid and progress, a second acquire is busy, release removes the file", async () => {
    const first = await acquireLock(lockDir);
    assert.ok("held" in first);
    first.held.set("transcript", 0.4);
    await first.held.release(); // waits for pending writes
    assert.equal(existsSync(lockFile()), false);
    const again = await acquireLock(lockDir);
    assert.ok("held" in again);
    again.held.set("transcript", 0.4);
    const busy = await acquireLock(lockDir);
    assert.ok("busy" in busy && busy.busy.pid === process.pid);
    assert.equal(lockText({ stage: "transcript", progress: 0.4 }), "transcript 40%");
    const seen = await readLock(lockDir);
    assert.deepEqual([seen?.pid, seen?.stage], [process.pid, "transcript"]);
    await again.held.release();
    assert.equal(await readLock(lockDir), null);
  });

  test("a lock of a process that is gone is stale: read as none and taken over", async () => {
    await hold({ pid: deadPid() });
    assert.equal(await readLock(lockDir), null);
    assert.equal(existsSync(lockFile()), false, "the stale file is removed");
    await hold({ pid: deadPid() });
    const taken = await acquireLock(lockDir);
    assert.ok("held" in taken);
    assert.equal(JSON.parse(await readFile(lockFile(), "utf8")).pid, process.pid);
    await taken.held.release();
  });

  test("a half-written lock file counts as held for a minute, then as stale", async () => {
    await mkdir(lockDir, { recursive: true });
    await writeFile(lockFile(), "");
    assert.ok((await readLock(lockDir)) !== null);
    const old = new Date(Date.now() - 120_000);
    await utimes(lockFile(), old, old);
    assert.equal(await readLock(lockDir), null);
  });
});

describe("index with a lock", () => {
  test("a held lock: `indexMedia` says what is running and starts nothing", async () => {
    await hold();
    await assert.rejects(indexMedia(ctx(), media), (e: { code?: string; message?: string }) => e.code === "INDEX_RUNNING" && /indexing in progress \(transcript 40%\)/.test(e.message ?? ""));
    assert.equal(existsSync(path.join(lockDir, "shots.json")), false, "no scan was started");
    assert.equal(existsSync(lockFile()), true, "the other run's lock is untouched");
  });

  test("the import hook reports the running index instead of starting a second one", async () => {
    await hold();
    await assert.rejects(importHook({ ...media, reused: false }, ctx()), (e: { code?: string; message?: string }) => e.code === "INDEX_RUNNING" && /transcript 40%/.test(e.message ?? ""));
    assert.equal(existsSync(path.join(lockDir, "shots.json")), false);
  });

  test("with wait the index starts when the other run is done, and reuses what it made", async () => {
    await hold();
    setTimeout(() => void rm(lockFile(), { force: true }), 400);
    const r = await indexMedia(ctx(), media, { wait: true, pollMs: 50 });
    assert.ok(r.shots.length >= 1);
    assert.equal(existsSync(lockFile()), false, "released when done");
  });

  test("a stale lock does not stop an index; the lock is gone afterwards, also after a failure", async () => {
    await hold({ pid: deadPid() });
    await indexMedia(ctx(), media);
    assert.equal(existsSync(lockFile()), false);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(indexMedia(ctx(), media, { force: true, signal: ac.signal }));
    assert.equal(existsSync(lockFile()), false, "a cancelled run releases the lock");
  });

  test("while it runs the lock shows the stage", async () => {
    const seen: string[] = [];
    const base = ctx();
    const watching: PluginContext = {
      ...base,
      aive: { ...base.aive, progress: (label: string, f: number) => { base.aive.progress(label, f); void readFile(lockFile(), "utf8").then((t) => seen.push(JSON.parse(t).stage), () => undefined); } },
    };
    await indexMedia(watching, media);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(seen.includes("pictures"), seen.join(","));
  });
});

describe("vision status", () => {
  test("shows running (stage, %) while another process indexes, and nothing extra when idle", async () => {
    const idle = await visionCommand.run(["status"], ctx());
    assert.doesNotMatch(idle.text, /running/);
    assert.equal((idle.data as { media: { indexing: unknown }[] }).media[0]!.indexing, null);
    await hold();
    const run = await visionCommand.run(["status"], ctx());
    assert.match(run.text, /index: running \(transcript 40%\)/);
    assert.deepEqual((run.data as { media: { indexing: { stage: string; progress: number; pid: number } }[] }).media[0]!.indexing, { stage: "transcript", progress: 0.4, pid: process.pid, startedAt: "2027-01-01T10:00:00.000Z" });
    await hold({ pid: deadPid() });
    assert.doesNotMatch((await visionCommand.run(["status"], ctx())).text, /running/, "a stale lock is not running");
  });

  test("plain `vision index` says it is running instead of starting another run", async () => {
    await hold();
    await assert.rejects(visionCommand.run(["index", "m1"], ctx()), (e: { code?: string }) => e.code === "INDEX_RUNNING");
  });
});

describe("vision <sub> --help", () => {
  test("prints that subcommand's usage and explanation only", async () => {
    const find = await visionCommand.run(["find", "--help"], ctx());
    assert.match(find.text, /^aive vision find "<text>" \[--media m1\] \[--limit N\]\nfind: the part of the footage/);
    assert.doesNotMatch(find.text, /aive vision index|zoom:/);
    const index = await visionCommand.run(["index", "-h"], ctx());
    assert.match(index.text, /^aive vision index .*--wait\]\nindex: shots, thumbnails/);
    assert.equal((await visionCommand.run(["describe", "--help"], ctx())).text.split("\n").length, 3, "two usage lines and the explanation");
    await assert.rejects(visionCommand.run(["nosuch", "--help"], ctx()), (e: { code?: string }) => e.code === "UNKNOWN_SUBCOMMAND");
  });
});
