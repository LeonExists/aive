/** `aive render` through the real CLI: settings, default output name, --range, --out, JSON result. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Project } from "../../src/core/types.ts";
import { BIN, cliEnv, jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "../cli/cli-helpers.ts";
import { countFrames, decodeAudio, makeToneVideo, tonePower } from "./helpers.ts";

describe("aive render (CLI)", () => {
  let sb: Sandbox;
  let dir: string;
  before(async () => {
    sb = await makeSandbox();
    dir = join(sb.work, "clip");
    const video = await makeToneVideo({ frames: 90, hz: 440 });
    assert.equal((await runCli(sb, ["new", "clip", "--fps", "30", "--width", "320", "--height", "180"])).code, 0);
    const imported = await runCli(sb, ["import", video, "--json"], dir);
    assert.equal(imported.code, 0, imported.stderr);
    const file = join(dir, "project.aive.json");
    const p = JSON.parse(await readFile(file, "utf8")) as Project;
    p.tracks = [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 2, out: 3, at: 0 }, { id: "c2", media: "m1", in: 0, out: 1, at: 1 }] }];
    await writeFile(file, `${JSON.stringify(p, null, 2)}\n`);
  });
  after(() => removeSandbox(sb));

  const cli = (args: string[]) => runCli(sb, args, dir);

  it("renders the timeline with the settings, then reuses every segment", async () => {
    assert.equal((await cli(["settings", "set", "render.segmentSeconds", "2", "--project"])).code, 0);
    const r = await cli(["render", "--encoder", "cpu", "--quality", "draft", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const data = jsonData(r) as { output: string; frames: number; duration: number; encoder: string; segments: { total: number; reused: number }; version: number };
    assert.equal(data.output, join(dir, "renders", `clip-v${data.version}.mp4`));
    assert.equal(data.frames, 60);
    assert.equal(data.duration, 2);
    assert.equal(data.encoder, "libx264");
    assert.deepEqual(data.segments, { total: 1, reused: 0 });
    assert.equal(await countFrames(data.output), 60);
    const pcm = await decodeAudio(data.output);
    assert.ok(tonePower(pcm, 440, 24000, 480) > 1e-4);

    const text = await cli(["render", "--encoder", "cpu", "--quality", "draft"]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /^Rendered renders[\\/]clip-v\d+\.mp4: 0:02\.000, 60 frames, encoder libx264, segments 1 \(1 reused\)\n$/);
  });

  it("--range and --out", async () => {
    const r = await cli(["render", "--range", "0.5-1.5", "--out", "part.mp4", "--encoder", "cpu", "--json"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const data = jsonData(r) as { output: string; frames: number };
    assert.equal(data.output, join(dir, "part.mp4"));
    assert.equal(data.frames, 30);
    assert.equal(await countFrames(data.output), 30);
  });

  it("errors are reported as JSON", async () => {
    const bad = await cli(["render", "--range", "9-10", "--json"]);
    assert.equal(bad.code, 1);
    assert.equal((JSON.parse(bad.stdout) as { error: { code: string } }).error.code, "RANGE_INVALID");
  });
});

describe("aive render (CLI): Ctrl+C", () => {
  let sb: Sandbox;
  let dir: string;
  before(async () => {
    sb = await makeSandbox();
    dir = join(sb.work, "long");
    const video = await makeToneVideo({ frames: 300, hz: 440 });
    assert.equal((await runCli(sb, ["new", "long", "--fps", "30", "--width", "1280", "--height", "720"])).code, 0);
    assert.equal((await runCli(sb, ["import", video], dir)).code, 0);
    const file = join(dir, "project.aive.json");
    const p = JSON.parse(await readFile(file, "utf8")) as Project;
    p.tracks = [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 0, out: 10, at: 0 }] }];
    await writeFile(file, `${JSON.stringify(p, null, 2)}\n`);
  });
  after(() => removeSandbox(sb));

  it("SIGINT stops the render, waits for ffmpeg and leaves no temp or output file", { skip: process.platform === "win32" && "no SIGINT delivery to a child on Windows" }, async () => {
    const cache = join(dir, ".aive", "render-cache");
    const child = spawn(process.execPath, [BIN, "render", "--encoder", "cpu", "--quality", "high", "--json"], { cwd: dir, env: cliEnv(sb), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    // wait until a segment is being encoded
    for (let i = 0; i < 400; i++) {
      const names = await readdir(cache).catch(() => [] as string[]);
      if (names.some((n) => n.startsWith(".v-"))) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    child.kill("SIGINT");
    const code = await exited;
    assert.equal(code, 1);
    assert.equal((JSON.parse(stdout) as { error: { code: string } }).error.code, "RENDER_ABORTED");
    assert.deepEqual((await readdir(cache)).filter((n) => n.startsWith(".")), [], "no temp files in the cache");
    const renders = await readdir(join(dir, "renders")).catch(() => [] as string[]);
    assert.deepEqual(renders, [], "no output and no temp output");
  });
});
