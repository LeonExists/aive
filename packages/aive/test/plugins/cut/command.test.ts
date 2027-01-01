import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readChangelog } from "../../../src/core/changelog.ts";
import { AiveError } from "../../../src/core/errors.ts";
import type { PluginContext } from "../../../src/core/plugin-api.ts";
import { testContext } from "../../helpers/plugin-ctx.ts";
import { readProject, writeProject } from "../../../src/core/project.ts";
import { newProject } from "../../../src/core/scaffold.ts";
import type { Clip, Project } from "../../../src/core/types.ts";
import { listVersions, saveVersion, undo } from "../../../src/core/versions.ts";
import { loadPlugins } from "../../../src/plugins/host.ts";
import plugin, { cutCommand, validate } from "../../../plugins/cut/index.ts";

let root: string;
let dir: string;
const settings: Record<string, unknown> = { "plugins.cut.minClipFrames": 3, "plugins.cut.ripple": true };
const ctx = (): PluginContext => testContext({ projectDir: dir, settings });

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-cut-"));
  settings["plugins.cut.ripple"] = true;
  dir = await newProject(root, "p");
  const p = await readProject(dir);
  p.media["m1"] = { path: "media/a.mp4", info: { duration: 100, hasVideo: true, hasAudio: true, fingerprint: "x" } };
  p.tracks[0] = {
    id: "v1",
    kind: "video",
    clips: [
      { id: "c1", media: "m1", in: 0, out: 10, at: 0 },
      { id: "c2", media: "m1", in: 20, out: 35, at: 10 },
    ],
  };
  await writeProject(dir, p);
  await saveVersion(dir, { message: "Add test clips", source: "auto" });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const clips = async (): Promise<Clip[]> => ((await readProject(dir)).tracks[0] as { clips: Clip[] }).clips;
const fail = (code: string) => (e: unknown) => e instanceof AiveError && e.code === code && e.hint.length > 0;

describe("aive cut commands", () => {
  test("trim edits the file, saves a version and logs what and why", async () => {
    const before = (await listVersions(dir)).length;
    const res = await cutCommand.run(["trim", "c1", "--out", "0:08", "--why", "tighten intro"], ctx());
    const c = await clips();
    assert.deepEqual([c[0]!.out, c[1]!.at], [8, 8], "ripple default from the setting");
    const versions = await listVersions(dir);
    assert.equal(versions.length, before + 1);
    const last = versions.at(-1)!;
    assert.deepEqual([last.source, last.why], ["cli", "tighten intro"]);
    assert.match(last.message, /^Trimmed c1 to 0:00\.000–0:08\.000/);
    const entry = (await readChangelog(dir)).at(-1)!;
    assert.deepEqual([entry.version, entry.what, entry.why], [last.n, last.message, "tighten intro"]);
    assert.equal(res.text.split("\n")[0], `v${last.n}: ${last.message}`);
    assert.equal((res.data as { version: number }).version, last.n);
    assert.deepEqual((res.data as { timelineSeconds: unknown }).timelineSeconds, { before: 25, after: 23 });
  });

  test("--no-ripple and the ripple setting", async () => {
    await cutCommand.run(["trim", "c1", "--out", "8", "--no-ripple"], ctx());
    assert.equal((await clips())[1]!.at, 10);
    settings["plugins.cut.ripple"] = false;
    await cutCommand.run(["trim", "c1", "--out", "6"], ctx());
    assert.equal((await clips())[1]!.at, 10, "setting off");
    await cutCommand.run(["trim", "c1", "--out", "4", "--ripple"], ctx());
    assert.equal((await clips())[1]!.at, 8, "--ripple overrides the setting (length 6 -> 4)");
  });

  test("split, remove, delete, move, pack, rough", async () => {
    await cutCommand.run(["split", "c2", "1:00.5"], ctx()).catch((e: unknown) => assert.ok(fail("SPLIT_OUTSIDE_CLIP")(e)));
    await cutCommand.run(["split", "c2", "12.5"], ctx());
    assert.deepEqual((await clips()).map((c) => c.id), ["c1", "c2", "c3"]);
    await cutCommand.run(["move", "c3", "--before", "c1"], ctx());
    assert.deepEqual((await clips()).map((c) => c.id), ["c3", "c1", "c2"]);
    await cutCommand.run(["remove", "c1"], ctx());
    assert.deepEqual((await clips()).map((c) => [c.id, c.at]), [["c3", 0], ["c2", 12.5]]);
    await cutCommand.run(["delete", "0-5", "--track", "v1"], ctx());
    assert.equal((await clips())[0]!.in, 27.5);
    await cutCommand.run(["pack", "v1"], ctx());
    await cutCommand.run(["rough", "m1", "10-20,1:00-1:05.5"], ctx());
    assert.deepEqual((await clips()).map((c) => [c.in, c.out, c.at]), [[10, 20, 0], [60, 65.5, 10]]);
    await cutCommand.run(["rough", "m1", "0-1", "--append"], ctx());
    assert.equal((await clips()).length, 3);
    await cutCommand.run(["move", "c3", "--index", "0"], ctx());
    assert.equal((await clips())[0]!.id, "c3");
  });

  test("a manual edit before a cut becomes its own version", async () => {
    const p = await readProject(dir);
    (p.tracks[0] as { clips: Clip[] }).clips[0]!.volume = 0.5;
    await writeProject(dir, p);
    const before = (await listVersions(dir)).length;
    await cutCommand.run(["remove", "c2", "--why", "drop outro"], ctx());
    const versions = await listVersions(dir);
    assert.equal(versions.length, before + 2);
    const [manual, cut] = versions.slice(-2);
    assert.deepEqual([manual!.message, manual!.source], ["Manual edit: c1.volume unset→0.5", "auto"]);
    assert.deepEqual([cut!.source, cut!.why], ["cli", "drop outro"]);
    // Undo returns to the manual edit, which still holds the volume change.
    await undo(dir);
    const back = await clips();
    assert.deepEqual([back.length, back[0]!.volume], [2, 0.5]);
  });

  test("an invalid manual edit is not saved: VALIDATION_FAILED, nothing written", async () => {
    const before = (await listVersions(dir)).length;
    const p = await readProject(dir);
    (p.tracks[0] as { clips: Clip[] }).clips[0]!.media = "m9";
    await writeProject(dir, p);
    const file = fs.readFileSync(path.join(dir, "project.aive.json"), "utf8");
    await assert.rejects(cutCommand.run(["remove", "c2"], ctx()), (e: unknown) => e instanceof AiveError && e.code === "VALIDATION_FAILED" && /unknown media "m9"/.test(e.message) && /aive validate/.test(e.hint));
    assert.equal((await listVersions(dir)).length, before);
    assert.equal(fs.readFileSync(path.join(dir, "project.aive.json"), "utf8"), file);
  });

  test("--json data lists created, changed and removed clip ids and the clip order", async () => {
    const split = (await cutCommand.run(["split", "c2", "12.5"], ctx())).data as { clipIds: unknown };
    assert.deepEqual(split.clipIds, { created: ["c3"], changed: ["c2"], removed: [], order: { v1: ["c1", "c2", "c3"] } });
    const gone = (await cutCommand.run(["remove", "c1"], ctx())).data as { clipIds: { removed: string[]; changed: string[]; order: unknown } };
    assert.deepEqual(gone.clipIds.removed, ["c1"]);
    assert.deepEqual(gone.clipIds.changed, ["c2", "c3"], "later clips move up (ripple)");
    assert.deepEqual(gone.clipIds.order, { v1: ["c2", "c3"] });
  });

  test("a no-op edit reports no change and adds no version", async () => {
    const before = (await listVersions(dir)).length;
    const res = await cutCommand.run(["pack", "v1"], ctx());
    assert.equal((await listVersions(dir)).length, before);
    assert.match(res.text, /^No change/);
    assert.equal((res.data as { changed: boolean }).changed, false);
  });

  test("errors leave the project and history alone", async () => {
    const before = (await listVersions(dir)).length;
    const file = fs.readFileSync(path.join(dir, "project.aive.json"), "utf8");
    await assert.rejects(cutCommand.run(["trim", "c9", "--out", "3"], ctx()), fail("CLIP_NOT_FOUND"));
    await assert.rejects(cutCommand.run(["trim", "c1"], ctx()), fail("TRIM_EMPTY"));
    await assert.rejects(cutCommand.run(["trim", "c1", "--out", "abc"], ctx()), fail("TIME_INVALID"));
    await assert.rejects(cutCommand.run(["trim", "c1", "--bogus"], ctx()), fail("USAGE"));
    await assert.rejects(cutCommand.run(["trim"], ctx()), fail("USAGE"));
    await assert.rejects(cutCommand.run(["delete", "10"], ctx()), fail("RANGE_INVALID"));
    await assert.rejects(cutCommand.run(["move", "c1", "--index", "x"], ctx()), fail("USAGE"));
    await assert.rejects(cutCommand.run(["rough", "m1", "5-"], ctx()), fail("TIME_INVALID"));
    assert.equal((await listVersions(dir)).length, before);
    assert.equal(fs.readFileSync(path.join(dir, "project.aive.json"), "utf8"), file);
  });

  test("a failing op on a dirty project creates no version and keeps the manual edit unsaved", async () => {
    const p = await readProject(dir);
    (p.tracks[0] as { clips: Clip[] }).clips[0]!.volume = 0.5;
    await writeProject(dir, p);
    const before = (await listVersions(dir)).length;
    const file = fs.readFileSync(path.join(dir, "project.aive.json"), "utf8");
    await assert.rejects(cutCommand.run(["trim", "c9", "--out", "3"], ctx()), fail("CLIP_NOT_FOUND"));
    await assert.rejects(cutCommand.run(["trim", "c1", "--out", "12", "--no-ripple"], ctx()), fail("RANGE_INVALID"));
    assert.equal((await listVersions(dir)).length, before);
    assert.equal(fs.readFileSync(path.join(dir, "project.aive.json"), "utf8"), file);
  });

  test("--ripple and --no-ripple are rejected where they mean nothing", async () => {
    for (const args of [["split", "c1", "3", "--no-ripple"], ["move", "c1", "--index", "1", "--ripple"], ["pack", "v1", "--no-ripple"], ["rough", "m1", "0-1", "--ripple"]]) {
      await assert.rejects(cutCommand.run(args, ctx()), (e) => fail("USAGE")(e) && /ripple/.test((e as Error).message), args.join(" "));
    }
  });

  test("unknown subcommand suggests the closest; help and no args print usage", async () => {
    await assert.rejects(cutCommand.run(["trm", "c1"], ctx()), (e) => fail("UNKNOWN_SUBCOMMAND")(e) && /Did you mean `trim`/.test((e as Error).message) && /aive cut rough/.test((e as AiveError).hint));
    assert.match((await cutCommand.run(["help"], ctx())).text, /aive cut trim/);
    assert.match((await cutCommand.run([], ctx())).text, /aive cut delete/);
  });

  test("an edit needs an open project", async () => {
    await assert.rejects(cutCommand.run(["remove", "c1"], testContext()), fail("PROJECT_NOT_FOUND"));
    assert.match((await cutCommand.run(["help"], testContext())).text, /usage|aive cut/i, "help works without a project");
  });
});

describe("validate hook", () => {
  const project = (): Project => ({
    aive: "1.0",
    output: { width: 1280, height: 720, fps: 30 },
    media: { m1: { path: "a.mp4", info: { duration: 60, hasVideo: true, hasAudio: true, fingerprint: "x" } } },
    tracks: [
      {
        id: "v1",
        kind: "video",
        clips: [
          { id: "c1", media: "m1", in: 0, out: 10, at: 0 },
          { id: "c2", media: "m1", in: 5, out: 5.067, at: 10 }, // 2 frames
          { id: "c3", media: "m1", in: 8, out: 8.1, at: 10.067 }, // exactly 3 frames
        ],
      },
    ],
  });

  test("flags clips under minClipFrames with a concrete fix", () => {
    const issues = validate(project(), ctx());
    assert.equal(issues.length, 1);
    const [i] = issues;
    assert.deepEqual([i!.severity, i!.source, i!.path], ["warning", "cut", "tracks[0].clips[1]"]);
    assert.match(i!.problem, /"c2".*2 output frames/);
    assert.match(i!.fix, /aive cut remove c2/);
    assert.match(i!.fix, /aive cut trim c2 --out 5\.1/);
  });

  test("respects the setting and survives clips of unknown length", () => {
    assert.equal(validate(project(), testContext({ settings: { "plugins.cut.minClipFrames": 1 } })).length, 0);
    assert.equal(validate(project(), testContext({ settings: { "plugins.cut.minClipFrames": 4 } })).length, 2);
    const p = project();
    delete (p.tracks[0] as { clips: Clip[] }).clips[0]!.out;
    delete p.media["m1"]!.info;
    assert.deepEqual(validate(p, ctx()), []);
  });
});

describe("plugin loading", () => {
  test("host loads cut with its command, settings, skill and hooks", async () => {
    const saved = process.env["AIVE_HOME"];
    process.env["AIVE_HOME"] = path.join(root, "home");
    try {
      const host = await loadPlugins({ enabled: ["cut"] });
      const status = host.get("cut");
      assert.equal(status?.state, "enabled", status?.reason);
      assert.deepEqual(status.hooks, ["cli", "validate"]);
      assert.deepEqual(host.commands().map((c) => c.name), ["cut"]);
      const defs = host.settingDefs();
      assert.deepEqual(defs.map((d) => d.key), ["plugins.cut.minClipFrames", "plugins.cut.ripple"]);
      assert.deepEqual([defs[0]!.default, defs[0]!.min, defs[0]!.integer, defs[1]!.default], [3, 1, true, true]);
      const skills = host.skills();
      assert.equal(skills.length, 1);
      assert.ok(fs.existsSync(path.join(skills[0]!.dir, "SKILL.md")));
      assert.equal(host.validators().length, 1);
      const issues = await host.validators()[0]!.validate!(project());
      assert.equal(issues.length, 1, "validate hook runs through the host with real settings");
      assert.equal(typeof plugin.validate, "function");
    } finally {
      if (saved === undefined) delete process.env["AIVE_HOME"];
      else process.env["AIVE_HOME"] = saved;
    }

    function project(): Project {
      return {
        aive: "1.0",
        output: { width: 1280, height: 720, fps: 30 },
        media: { m1: { path: "a.mp4", info: { duration: 60, hasVideo: true, hasAudio: true, fingerprint: "x" } } },
        tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", in: 0, out: 0.034, at: 0 }] }],
      };
    }
  });
});
