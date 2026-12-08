import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isAiveError } from "../../src/core/errors.ts";
import { newProject } from "../../src/core/scaffold.ts";
import { isDirty, listVersions } from "../../src/core/versions.ts";
import { readChangelog } from "../../src/core/changelog.ts";
import { validateProject } from "../../src/core/validate.ts";

let parent: string;
const now = (): Date => new Date(Date.UTC(2026, 11, 7, 12, 0, 0));
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "aive-scaffold-"));
});
afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
});

const isDir = async (p: string): Promise<boolean> => (await stat(p).catch(() => null))?.isDirectory() ?? false;
async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (err: unknown) => isAiveError(err) && err.code === code && err.hint.length > 0);
}

describe("newProject", () => {
  it("creates the layout and version 1", async () => {
    const dir = await newProject(parent, "My Video", { now });
    assert.equal(dir, join(parent, "My Video"));
    for (const d of ["aive", "media", "renders", ".aive"]) assert.ok(await isDir(join(dir, d)), d);
    for (const f of ["style.md", "aive/brief.md", "aive/rules.md", "aive/workflow.md", "aive/brand.md", "aive/memory.md", "aive/changelog.md", ".gitignore"]) {
      assert.ok((await readFile(join(dir, f), "utf8")).length > 0, f);
    }
    const text = await readFile(join(dir, "project.aive.json"), "utf8");
    assert.ok(text.endsWith("}\n"));
    assert.deepEqual(JSON.parse(text), {
      aive: "1.0",
      output: { width: 1920, height: 1080, fps: 30 },
      media: {},
      tracks: [
        { id: "v1", kind: "video", clips: [] },
      ],
    });
    assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    assert.match(await readFile(join(dir, ".gitignore"), "utf8"), /^\.aive\/\*$[\s\S]*^!\.aive\/versions\/$[\s\S]*^renders\/$/m);
    assert.match(await readFile(join(dir, "aive", "workflow.md"), "utf8"), /stop/i);
    assert.match(await readFile(join(dir, "aive", "workflow.md"), "utf8"), /aive frames --media/);

    const versions = await listVersions(dir);
    assert.equal(versions.length, 1);
    assert.deepEqual([versions[0]!.n, versions[0]!.source, versions[0]!.message], [1, "new", "New project"]);
    assert.equal(await isDirty(dir), false);
    const log = await readChangelog(dir);
    assert.equal(log.length, 1);
    assert.equal(log[0]!.what, "New project");
  });

  it("honours output options", async () => {
    const dir = await newProject(parent, "vertical", { width: 1080, height: 1920, fps: 60, now });
    assert.deepEqual(JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")).output, { width: 1080, height: 1920, fps: 60 });
  });

  it("accepts an existing empty folder and creates a missing parent", async () => {
    await mkdir(join(parent, "empty"));
    await newProject(parent, "empty", { now });
    await newProject(join(parent, "deeper", "still"), "p", { now });
  });

  it("rejects unsafe names", async () => {
    for (const bad of ["", "a/b", "a\\b", "..", ".", "a:b", "x*", " lead", "trail ", "dot.", "CON", "nul.txt", 'a"b', "a<b", "a>b", "a|b", "a?b", "a\u0001b", "a\nb", "x".repeat(101)]) {
      await expectCode(newProject(parent, bad, { now }), "NAME_INVALID");
    }
    for (const good of ["a-b_c.d", "my video 2", "v1.2", "Zürich Reise", "日本旅行", "x".repeat(100)]) await newProject(parent, good, { now });
  });

  it("rejects an existing non-empty folder and leaves it untouched", async () => {
    await mkdir(join(parent, "busy"));
    await writeFile(join(parent, "busy", "keep.txt"), "x");
    await expectCode(newProject(parent, "busy", { now }), "PROJECT_EXISTS");
    assert.equal(await readFile(join(parent, "busy", "keep.txt"), "utf8"), "x");
  });

  it("scaffolded project passes validateProject", async () => {
    const dir = await newProject(parent, "valid", { now });
    const result = await validateProject(JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")), { plugins: [] });
    assert.deepEqual(result.errors, []);
    assert.equal(result.ok, true);
  });

  it("validates output options", async () => {
    for (const o of [{ fps: 0 }, { fps: -1 }, { fps: 241 }, { fps: Number.NaN }, { width: 1921 }, { height: 15 }, { width: 0 }, { height: 1080.5 }]) {
      await expectCode(newProject(parent, "bad-out", { now, ...o }), "OUTPUT_INVALID");
    }
    assert.equal(await isDir(join(parent, "bad-out")), false);
    await newProject(parent, "ok-out", { now, width: 16, height: 16, fps: 240 });
  });

  it("rejects a target path that is a file", async () => {
    await writeFile(join(parent, "afile"), "x");
    await expectCode(newProject(parent, "afile", { now }), "PROJECT_EXISTS");
    assert.equal(await readFile(join(parent, "afile"), "utf8"), "x");
  });

  it("removes what it created when creation fails midway", async () => {
    const bad = (): Date => {
      throw new Error("clock broke");
    };
    await assert.rejects(newProject(parent, "half", { now: bad }), /clock broke/);
    assert.equal(await isDir(join(parent, "half")), false);
    await mkdir(join(parent, "pre"));
    await assert.rejects(newProject(parent, "pre", { now: bad }), /clock broke/);
    assert.deepEqual(await readdir(join(parent, "pre")), []);
  });
});
