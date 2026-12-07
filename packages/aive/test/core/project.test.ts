import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AiveError } from "../../src/core/errors.ts";
import { projectFilePath, readProject, readProjectRaw, writeProject } from "../../src/core/project.ts";
import { PROJECT_FILE, type Project } from "../../src/core/types.ts";

const roots: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "aive-project-"));
  roots.push(dir);
  return dir;
}
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const sample: Project = {
  aive: "1.0",
  output: { width: 1280, height: 720, fps: 30 },
  media: { m1: { path: "media/a.mp4" } },
  tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "m1", at: 0, out: 5 }] }],
};

test("missing project file -> PROJECT_NOT_FOUND with `aive new` hint", async () => {
  const dir = await tempDir();
  for (const fn of [readProject, readProjectRaw]) {
    await assert.rejects(
      fn(dir),
      (e) => e instanceof AiveError && e.code === "PROJECT_NOT_FOUND" && e.hint.includes("aive new <name>"),
    );
  }
});

/** Asserts readProjectRaw rejects `text` with PROJECT_JSON_INVALID at the given line/column. */
async function assertJsonError(text: string, line: number, column: number, what: RegExp): Promise<void> {
  const dir = await tempDir();
  await writeFile(projectFilePath(dir), text);
  await assert.rejects(readProjectRaw(dir), (e) => {
    assert.ok(e instanceof AiveError);
    assert.equal(e.code, "PROJECT_JSON_INVALID");
    assert.equal(e.details?.["line"], line, e.message);
    assert.equal(e.details?.["column"], column, e.message);
    assert.match(e.message, new RegExp(`^Invalid JSON at line ${line}, column ${column}: `));
    assert.match(e.message, what);
    assert.ok(!e.message.includes("\n"), "message is a single line");
    assert.ok(e.hint.length > 0);
    return true;
  });
}

test("bad JSON: stray comma", async () => {
  await assertJsonError('{\n  "aive": "1.0",\n  "output": {,\n}\n', 3, 14, /unexpected character `,`/);
});

test("bad JSON: trailing comma is reported at the comma", async () => {
  await assertJsonError('{\n  "a": 1,\n  "b": 2,\n}\n', 3, 9, /trailing comma/);
  await assertJsonError('{"a": [1, 2,\n]}', 1, 12, /trailing comma/);
});

test("bad JSON: unquoted value and unquoted key", async () => {
  await assertJsonError('{\n  "aive": 1.0,\n  "x": hello\n}', 3, 8, /unexpected `hello`/);
  await assertJsonError('{\n  aive: "1.0"\n}', 2, 3, /property name `aive` must be in double quotes/);
});

test("bad JSON: comments are rejected", async () => {
  await assertJsonError('{\n  // the version\n  "aive": "1.0"\n}', 2, 3, /comments are not allowed/);
  await assertJsonError('{ /* x */ }', 1, 3, /comments are not allowed/);
});

test("bad JSON: CRLF files count lines and columns correctly", async () => {
  await assertJsonError('{\r\n  "a": 1,\r\n  "b": oops\r\n}\r\n', 3, 8, /unexpected `oops`/);
  await assertJsonError('{\r\n  "a": 1,\r\n  "b": 2,\r\n}\r\n', 3, 9, /trailing comma/);
});

test("bad JSON: truncated file reports the end of the file", async () => {
  await assertJsonError('{\n  "aive": "1.0"', 2, 16, /unexpected end of file/);
  await assertJsonError('{\n  "aive": "1.0', 2, 11, /unterminated string/);
});

test("bad JSON: single quotes, bad escapes and trailing garbage", async () => {
  await assertJsonError("{'a': 1}", 1, 2, /single quotes/);
  await assertJsonError('{"a": "x\\qy"}', 1, 9, /invalid escape/);
  await assertJsonError('{"a": 1} x', 1, 10, /unexpected `x`/);
});

test("write then read round-trips, 2-space JSON with trailing newline, no temp files left", async () => {
  const dir = await tempDir();
  await writeProject(dir, sample);
  const text = await readFile(path.join(dir, PROJECT_FILE), "utf8");
  assert.equal(text, `${JSON.stringify(sample, null, 2)}\n`);
  assert.ok(text.includes('\n  "aive": "1.0"'));
  assert.deepEqual(await readProject(dir), sample);
  assert.deepEqual(await readdir(dir), [PROJECT_FILE]);
});

test("write replaces an existing file atomically and fails cleanly when the directory is missing", async () => {
  const dir = await tempDir();
  await writeProject(dir, sample);
  const changed: Project = { ...sample, output: { ...sample.output, fps: 60 } };
  await writeProject(dir, changed);
  assert.equal((await readProject(dir)).output.fps, 60);
  assert.deepEqual(await readdir(dir), [PROJECT_FILE]);
  await assert.rejects(writeProject(path.join(dir, "nope"), sample));
});

test("readProject migrates (version check applies) but a newer file is rejected", async () => {
  const dir = await tempDir();
  await writeFile(projectFilePath(dir), JSON.stringify({ ...sample, aive: "9.0" }));
  await assert.rejects(readProject(dir), (e) => e instanceof AiveError && e.code === "PROJECT_VERSION_NEWER");
  assert.equal(((await readProjectRaw(dir)) as Project).aive, "9.0");
});
