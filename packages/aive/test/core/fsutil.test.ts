import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writeFileAtomic } from "../../src/core/fsutil.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aive-fsutil-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("creates parent folders, writes text and bytes, overwrites, leaves no temp file", async () => {
    const f = join(dir, "a", "b", "x.json");
    await writeFileAtomic(f, "one");
    assert.equal(await readFile(f, "utf8"), "one");
    await writeFileAtomic(f, new Uint8Array([0, 255, 10]));
    assert.deepEqual([...(await readFile(f))], [0, 255, 10]);
    assert.deepEqual(await readdir(join(dir, "a", "b")), ["x.json"]);
  });

  it("removes the temp file and rethrows when the rename fails", async () => {
    const target = join(dir, "t");
    await writeFile(join(dir, "keep"), "k");
    await writeFileAtomic(join(target, "inner"), "x"); // target is now a directory
    await assert.rejects(writeFileAtomic(target, "y"));
    assert.deepEqual((await readdir(dir)).sort(), ["keep", "t"]);
  });
});
