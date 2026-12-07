import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readChangelog } from "../../src/core/changelog.ts";
import { isAiveError } from "../../src/core/errors.ts";
import { currentVersion, isDirty, listVersions, readVersion, restoreVersion, saveVersion, undo } from "../../src/core/versions.ts";

let dir: string;
let tick: number;
const now = (): Date => new Date(Date.UTC(2026, 11, 7, 12, 0, tick++));
const opts = { now };
const file = (): string => join(dir, "project.aive.json");
const write = (text: string): Promise<void> => writeFile(file(), text);
const read = (): Promise<string> => readFile(file(), "utf8");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aive-versions-"));
  tick = 0;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (err: unknown) => isAiveError(err) && err.code === code && err.hint.length > 0);
}

describe("versions", () => {
  it("saves a version with snapshot, index and changelog entry", async () => {
    const text = '{"a":1}\r\n  ';
    await write(text);
    const v = await saveVersion(dir, { message: "First", why: "Because", source: "cli" }, opts);
    assert.ok(v);
    assert.equal(v.n, 1);
    assert.equal(v.source, "cli");
    assert.equal(v.why, "Because");
    assert.equal(v.time, "2026-12-07T12:00:00.000Z");
    assert.equal(v.hash, createHash("sha256").update(text).digest("hex"));
    assert.equal(await readFile(join(dir, ".aive", "versions", "v0001.json"), "utf8"), text);
    const index = JSON.parse(await readFile(join(dir, ".aive", "versions", "index.json"), "utf8"));
    assert.deepEqual(index, [v]);
    const log = await readChangelog(dir);
    assert.equal(log.length, 1);
    assert.deepEqual([log[0]!.version, log[0]!.what, log[0]!.why], [1, "First", "Because"]);
  });

  it("returns null when content equals the latest version", async () => {
    await write("A");
    assert.ok(await saveVersion(dir, { message: "one", source: "cli" }, opts));
    assert.equal(await saveVersion(dir, { message: "again", source: "cli" }, opts), null);
    assert.equal((await listVersions(dir)).length, 1);
    assert.equal((await readChangelog(dir)).length, 1);
  });

  it("lists, reads and tracks the current version", async () => {
    assert.deepEqual(await listVersions(dir), []);
    assert.equal(await currentVersion(dir), null);
    await write("A");
    await saveVersion(dir, { message: "a", source: "cli" }, opts);
    await write("B");
    await saveVersion(dir, { message: "b", source: "auto" }, opts);
    assert.equal((await currentVersion(dir))?.n, 2);
    assert.equal(await readVersion(dir, 1), "A");
    assert.equal(await readVersion(dir, 2), "B");
    await expectCode(readVersion(dir, 9), "VERSION_NOT_FOUND");
  });

  it("isDirty compares the project file with the latest version", async () => {
    await write("A");
    assert.equal(await isDirty(dir), true);
    await saveVersion(dir, { message: "a", source: "cli" }, opts);
    assert.equal(await isDirty(dir), false);
    await write("A ");
    assert.equal(await isDirty(dir), true);
  });

  it("errors when the project file is missing", async () => {
    await expectCode(saveVersion(dir, { message: "x", source: "cli" }, opts), "PROJECT_NOT_FOUND");
  });

  it("undo goes back one step as a new version", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const v = await undo(dir, 1, opts);
    assert.equal(v.n, 4);
    assert.equal(v.source, "undo");
    assert.equal(v.message, "Undo: back to v2");
    assert.equal(await read(), "B");
    assert.equal((await listVersions(dir)).length, 4);
    assert.equal(await isDirty(dir), false);
    assert.equal((await readChangelog(dir)).at(-1)?.what, "Undo: back to v2");
  });

  it("undo goes back two steps", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const v = await undo(dir, 2, opts);
    assert.equal(v.message, "Undo: back to v1");
    assert.equal(await read(), "A");
    assert.equal(await readVersion(dir, 3), "C");
  });

  it("undo twice goes back two edits, then runs out", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const v4 = await undo(dir, 1, opts);
    assert.deepEqual([v4.n, v4.restored, await read()], [4, 2, "B"]);
    const v5 = await undo(dir, 1, opts);
    assert.deepEqual([v5.n, v5.restored, await read()], [5, 1, "A"]);
    await expectCode(undo(dir, 1, opts), "NOTHING_TO_UNDO");
    assert.equal(await read(), "A");
  });

  it("undo 2 equals undo twice", async () => {
    for (const t of ["A", "B", "C", "D"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const v = await undo(dir, 2, opts);
    assert.deepEqual([v.restored, await read()], [2, "B"]);
    await undo(dir, 1, opts);
    assert.equal(await read(), "A");
  });

  it("an edit after an undo is undone back to the pre-edit state", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    await undo(dir, 1, opts); // v4 = B
    await write("E");
    await saveVersion(dir, { message: "E", source: "cli" }, opts); // v5
    await undo(dir, 1, opts);
    assert.equal(await read(), "B");
    await undo(dir, 1, opts);
    assert.equal(await read(), "A");
    await expectCode(undo(dir, 1, opts), "NOTHING_TO_UNDO");
  });

  it("undo after restoreVersion returns to the state before the restore", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const r = await restoreVersion(dir, 1, opts);
    assert.equal(r.restored, undefined);
    await undo(dir, 1, opts);
    assert.equal(await read(), "C");
  });

  it("undo to content equal to the current file still records a version", async () => {
    for (const t of ["A", "B", "A"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    const v = await undo(dir, 2, opts);
    assert.equal(v.n, 4);
    assert.equal(await read(), "A");
  });

  it("undo preserves an unsaved manual edit as its own version", async () => {
    await write("A");
    await saveVersion(dir, { message: "a", source: "cli" }, opts);
    await write("A-manual");
    const v = await undo(dir, 1, opts);
    const all = await listVersions(dir);
    assert.deepEqual(all.map((x) => [x.n, x.source]), [[1, "cli"], [2, "auto"], [3, "undo"]]);
    assert.equal(all[1]!.message, "Unsaved manual edit (saved before undo)");
    assert.equal(await readVersion(dir, 2), "A-manual");
    assert.equal(v.message, "Undo: back to v1");
    assert.equal(await read(), "A");
  });

  it("throws NOTHING_TO_UNDO when history is too short", async () => {
    await write("A");
    await saveVersion(dir, { message: "a", source: "cli" }, opts);
    await expectCode(undo(dir, 1, opts), "NOTHING_TO_UNDO");
    await write("B");
    await saveVersion(dir, { message: "b", source: "cli" }, opts);
    await expectCode(undo(dir, 2, opts), "NOTHING_TO_UNDO");
    assert.equal(await read(), "B");
  });

  it("restoreVersion restores an explicit version, saving unsaved edits first", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    await write("D-manual");
    const v = await restoreVersion(dir, 1, opts);
    assert.equal(v.n, 5);
    assert.equal(v.source, "undo");
    assert.equal(v.message, "Restore: back to v1");
    assert.equal(await read(), "A");
    assert.equal(await readVersion(dir, 4), "D-manual");
  });

  it("restoreVersion rejects unknown versions", async () => {
    await write("A");
    await saveVersion(dir, { message: "a", source: "cli" }, opts);
    await expectCode(restoreVersion(dir, 7, opts), "VERSION_NOT_FOUND");
  });

  it("missing index: numbering continues after existing snapshots, which are never overwritten", async () => {
    for (const t of ["A", "B"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    await rm(join(dir, ".aive", "versions", "index.json"));
    const rebuilt = await listVersions(dir);
    assert.deepEqual(rebuilt.map((v) => v.n), [1, 2]);
    assert.equal(rebuilt[1]!.hash, createHash("sha256").update("B").digest("hex"));
    await write("C");
    const v = await saveVersion(dir, { message: "C", source: "cli" }, opts);
    assert.equal(v?.n, 3);
    assert.equal(await readVersion(dir, 1), "A");
    assert.equal(await readVersion(dir, 2), "B");
    assert.equal(await readVersion(dir, 3), "C");
    assert.deepEqual((await listVersions(dir)).map((x) => x.n), [1, 2, 3]);
  });

  it("an invalid index throws VERSIONS_CORRUPT and leaves snapshots untouched", async () => {
    await write("A");
    await saveVersion(dir, { message: "A", source: "cli" }, opts);
    const idx = join(dir, ".aive", "versions", "index.json");
    for (const bad of ["not json", "{}", '[{"n":"1"}]', '[{"n":1,"time":"t","hash":"h","message":"m","source":"bogus"}]', "[null]"]) {
      await writeFile(idx, bad);
      await expectCode(listVersions(dir), "VERSIONS_CORRUPT");
      await write("B");
      await expectCode(saveVersion(dir, { message: "B", source: "cli" }, opts), "VERSIONS_CORRUPT");
      assert.equal(await readFile(join(dir, ".aive", "versions", "v0001.json"), "utf8"), "A");
    }
  });

  it("even with a stale index, an existing snapshot file is not overwritten", async () => {
    await write("A");
    await saveVersion(dir, { message: "A", source: "cli" }, opts);
    // index lists v1 only, but a v0002.json exists (e.g. left by a crash before the index was written)
    await writeFile(join(dir, ".aive", "versions", "v0002.json"), "orphan");
    await write("B");
    const v = await saveVersion(dir, { message: "B", source: "cli" }, opts);
    assert.equal(v?.n, 3);
    assert.equal(await readFile(join(dir, ".aive", "versions", "v0002.json"), "utf8"), "orphan");
  });

  it("undo with no versions and a dirty file saves it and reports NOTHING_TO_UNDO", async () => {
    await write("A");
    await assert.rejects(undo(dir, 1, opts), (err: unknown) => isAiveError(err) && err.code === "NOTHING_TO_UNDO" && /saved as v1/.test(err.message));
    assert.equal((await listVersions(dir)).length, 1);
    assert.equal(await read(), "A");
  });

  it("a manual edit between two undos is preserved and undone first", async () => {
    for (const t of ["A", "B", "C"]) {
      await write(t);
      await saveVersion(dir, { message: t, source: "cli" }, opts);
    }
    await undo(dir, 1, opts); // v4 = B
    await write("B-manual");
    await undo(dir, 1, opts); // saves v5 (manual), then goes back to B
    assert.equal(await read(), "B");
    assert.equal(await readVersion(dir, 5), "B-manual");
    await undo(dir, 1, opts);
    assert.equal(await read(), "A");
  });

  it("serialises concurrent saves in one process", async () => {
    await write("A");
    const results = await Promise.all([1, 2, 3].map(async (i) => saveVersion(dir, { message: `m${i}`, source: "cli" }, opts)));
    assert.deepEqual(results.map((r) => r?.n ?? null), [1, null, null]);
    assert.equal((await readChangelog(dir)).length, 1);
  });

  it("leaves no temp files behind", async () => {
    await write("A");
    await saveVersion(dir, { message: "A", source: "cli" }, opts);
    assert.deepEqual((await readdir(join(dir, ".aive", "versions"))).sort(), ["index.json", "v0001.json"]);
    assert.deepEqual((await readdir(join(dir, "aive"))).sort(), ["changelog.md"]);
  });
});
