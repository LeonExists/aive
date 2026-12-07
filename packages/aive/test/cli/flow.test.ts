/** The whole Phase 1 flow through the real CLI: new, import, validate, edit, cut, history, undo, frames, cursor, doctor, render. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { makeTestVideo } from "../helpers/media.ts";
import { writeCursor } from "../../src/preview/cursor.ts";
import type { Project } from "../../src/core/types.ts";
import { BIN, cliEnv, jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

describe("cli flow", () => {
  let sb: Sandbox;
  let dir: string;
  let video: string;
  before(async () => {
    sb = await makeSandbox();
    dir = join(sb.work, "demo");
    video = await makeTestVideo({ seconds: 4, width: 320, height: 240, fps: 30 });
  });
  after(() => removeSandbox(sb));

  const cli = (args: string[]) => runCli(sb, args, dir);
  const readProject = async (): Promise<Project> => JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project;

  it("new, then import with a proxy at height 144", async () => {
    assert.equal((await runCli(sb, ["new", "demo", "--fps", "30"])).code, 0);
    assert.equal((await cli(["settings", "set", "preview.proxyHeight", "144", "--project"])).code, 0);
    const r = await cli(["import", video, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const data = jsonData(r) as { version: number; imported: { id: string; proxy: string; duration: number }[] };
    assert.equal(data.imported[0]!.id, "m1");
    assert.ok(data.imported[0]!.proxy.length > 0);
    assert.ok(Math.abs(data.imported[0]!.duration - 4) < 0.2);
    assert.equal(data.version, 2);
    assert.match((await cli(["history"])).stdout, /Imported m1 \(test-4s-/);
    await stat(join(dir, (await readProject()).media["m1"]!.proxy!));

    const again = jsonData(await cli(["import", video, "--json"])) as { version: number | null; imported: { reused: boolean }[] };
    assert.equal(again.version, null);
    assert.equal(again.imported[0]!.reused, true);
  });

  it("validate passes, then a manual edit is saved as a version", async () => {
    const ok = await cli(["validate"]);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, "Project is valid.\n");

    const p = await readProject();
    p.output.background = "#101010";
    await writeFile(join(dir, "project.aive.json"), `${JSON.stringify(p, null, 2)}\n`);
    const saved = await cli(["validate"]);
    assert.equal(saved.code, 0);
    assert.match(saved.stdout, /Saved v3: Manual edit of project file/);
    assert.match((await cli(["history"])).stdout.split("\n")[0]!, /^v3\s+\d{4}-\d\d-\d\d \d\d:\d\d\s+auto\s+Manual edit of project file$/);
    assert.doesNotMatch((await cli(["validate"])).stdout, /Saved/, "unchanged file saves nothing");
  });

  it("cut rough through the plugin command, history lists it, undo restores", async () => {
    const cut = await cli(["cut", "rough", "m1", "0-1,2-3", "--why", "test", "--json"]);
    assert.equal(cut.code, 0, cut.stderr);
    assert.equal(JSON.parse(cut.stdout).ok, true);
    const first = (await cli(["history"])).stdout.split("\n")[0]!;
    assert.match(first, /^v4\s+.*\scli\s+.* — test$/);
    const clips = (p: Project): number => p.tracks.reduce((n, t) => n + (t.kind === "graphics" ? 0 : t.clips.length), 0);
    assert.equal(clips(await readProject()), 2);

    const undone = await cli(["undo"]);
    assert.equal(undone.code, 0);
    assert.match(undone.stdout, /Undid 1 edit: the project is back to v3 \(saved as v5\)\./);
    assert.equal(clips(await readProject()), 0);
    const limited = (await cli(["history", "--limit", "2"])).stdout;
    assert.match(limited, /^v5\s.*\n.*v4 .*\n\(3 older versions not shown/s);

    const to = await cli(["undo", "--to", "4", "--json"]);
    assert.equal((jsonData(to) as { restored: number }).restored, 4);
    assert.equal(clips(await readProject()), 2);
    const p = await readProject();
    p.output.background = "#202020";
    await writeFile(join(dir, "project.aive.json"), `${JSON.stringify(p, null, 2)}\n`);
    const manual = jsonData(await cli(["undo", "--json"])) as { manualEditVersion: number | null; version: number };
    assert.equal(manual.manualEditVersion, manual.version - 1, "the manual edit was saved before undoing");
    assert.equal((await cli(["undo", "--to", "99"])).code, 1);
    assert.equal((await cli(["undo", "0"])).code, 1);
  });

  it("frames writes PNGs at the given times", async () => {
    const r = await cli(["frames", "0.5,1.5", "--width", "160", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const { frames } = jsonData(r) as { frames: { t: number; frame: number; path: string }[] };
    assert.deepEqual(frames.map((f) => [f.t, f.frame]), [[0.5, 15], [1.5, 45]]);
    for (const f of frames) {
      const png = await readFile(f.path);
      assert.equal(png.subarray(1, 4).toString(), "PNG");
      assert.equal(png.readUInt32BE(16), 160, "width");
    }
    const text = (await cli(["frames", "0:00.5,1.5", "--width", "160"])).stdout.trim().split("\n");
    assert.match(text[0]!, /^0:00\.500 {2}frame 15 {2}\.aive[\\/]frames[\\/]frame-\d{9}-f\d{7}\.png$/);
    assert.equal(text.length, 2);

    const past = jsonData(await cli(["frames", "0.5,5", "--width", "64", "--json"])) as { timeline: number; frames: { beyondEnd: boolean }[] };
    assert.equal(past.timeline, 2);
    assert.deepEqual(past.frames.map((f) => f.beyondEnd), [false, true]);
    const pastText = await cli(["frames", "5", "--width", "64"]);
    assert.equal(pastText.code, 0);
    assert.match(pastText.stdout, /warning: 1 frame past the end of the timeline \(0:02\.000\)/);

    const range = jsonData(await cli(["frames", "0-1@4", "--width", "64", "--json"])) as { frames: unknown[] };
    assert.equal(range.frames.length, 4);
  });

  it("frames rejects too many frames, --grid and an invalid project", async () => {
    const many = await cli(["frames", "0-100@10", "--json"]);
    assert.equal(many.code, 1);
    assert.equal((JSON.parse(many.stdout) as { error: { code: string } }).error.code, "TOO_MANY_FRAMES");
    const grid = await cli(["frames", "1", "--grid"]);
    assert.equal(grid.code, 1);
    assert.match(grid.stderr, /Phase 2/);
    assert.equal((await cli(["frames", "abc"])).code, 1);
  });

  it("cursor prints what the preview recorded", async () => {
    assert.match((await cli(["cursor"])).stdout, /No cursor yet/);
    await writeCursor(dir, await readProject(), 0.5);
    const r = await cli(["cursor"]);
    assert.match(r.stdout, /^0:00\.500 \(frame 15\) → clip c\d+ on v1, m1 at 0:00\.500/);
    const j = jsonData(await cli(["cursor", "--json"])) as { cursor: { frame: number } };
    assert.equal(j.cursor.frame, 15);
  });

  it("settings explain and plugins list work inside the project", async () => {
    assert.match((await cli(["settings", "explain", "render.encoder"])).stdout, /^render\.encoder: /);
    assert.equal((await cli(["settings", "get", "preview.proxyHeight"])).stdout.trim(), "144");
    assert.match((await cli(["plugins", "list"])).stdout, /^cut\s+\S+\s+enabled\s/m);
    assert.equal((await cli(["settings", "get", "plugins.cut.ripple"])).code, 0, "plugin settings are known");
  });

  it("doctor --json reports ok", async () => {
    const r = await cli(["doctor", "--json"]);
    assert.equal(r.code, 0, r.stdout);
    const { checks } = jsonData(r) as { checks: { name: string; ok: boolean }[] };
    assert.deepEqual(checks.map((c) => c.name), ["node", "ffmpeg", "ffprobe", "encoders", "AIVE_HOME", "plugins", "project"]);
    assert.ok(checks.every((c) => c.ok));
  });

  it("doctor fails with exit 1 when ffmpeg is missing", async () => {
    const r = await new Promise<{ code: number; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [BIN, "doctor", "--json"], { cwd: dir, env: { ...cliEnv(sb), AIVE_FFMPEG: join(sb.root, "no-such-ffmpeg"), AIVE_FFPROBE: join(sb.root, "no-such-ffprobe") } });
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
      child.on("close", (code) => resolve({ code: code ?? -1, stdout }));
    });
    assert.equal(r.code, 1);
    const doc = JSON.parse(r.stdout) as { ok: boolean; error: { code: string; details: { checks: { name: string; ok: boolean }[] } } };
    assert.equal(doc.error.code, "DOCTOR_FAILED");
    assert.equal(doc.error.details.checks.find((c) => c.name === "ffmpeg")?.ok, false);
  });

  it("render: a clear NOT_IMPLEMENTED until the render module exists, otherwise a video file", async () => {
    const r = await cli(["render", "--json"]);
    const doc = JSON.parse(r.stdout) as { ok: boolean; error?: { code: string }; data?: { output: string } };
    if (doc.ok) {
      assert.equal(r.code, 0);
      await stat(doc.data!.output);
    } else {
      assert.equal(r.code, 1);
      assert.equal(doc.error!.code, "NOT_IMPLEMENTED");
    }
    assert.equal((await cli(["render", "--encoder", "magic"])).code, 1);
    assert.equal((await cli(["render", "--range", "5-1"])).code, 1);
  });
});
