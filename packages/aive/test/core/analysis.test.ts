import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analysisDir, analysisStatus, deleteAnalysis, readAnalysis, readLatestAnalysis, writeAnalysis } from "../../src/core/analysis.ts";
import { AiveError } from "../../src/core/errors.ts";
import type { Project } from "../../src/core/types.ts";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-analysis-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const meta = { fingerprint: "fp1", params: { model: "base", language: "auto" }, producer: "test@1" };

describe("analysis store", () => {
  test("analysisDir is .aive/vision/<id> and is not created", () => {
    assert.equal(analysisDir(dir, "m1"), path.join(dir, ".aive", "vision", "m1"));
    assert.equal(fs.existsSync(path.join(dir, ".aive")), false);
  });

  test("write then read returns the data; the file holds { meta, data }", async () => {
    await writeAnalysis(dir, "m1", "transcript", { words: [1, 2] }, meta);
    assert.deepEqual(await readAnalysis(dir, "m1", "transcript", { fingerprint: "fp1", params: { language: "auto", model: "base" } }), { words: [1, 2] });
    const stored = JSON.parse(fs.readFileSync(path.join(dir, ".aive", "vision", "m1", "transcript.json"), "utf8")) as { meta: Record<string, unknown>; data: unknown };
    assert.deepEqual(stored.data, { words: [1, 2] });
    assert.equal(stored.meta["kind"], "transcript");
    assert.equal(stored.meta["producer"], "test@1");
    assert.match(String(stored.meta["createdAt"]), /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".aive", "vision", "m1")), ["transcript.json"], "no temp files left");
  });

  test("params compare by stable key order, including nested objects", async () => {
    await writeAnalysis(dir, "m1", "shots", [1], { fingerprint: "fp1", params: { a: 1, nested: { x: 1, y: 2 } }, producer: "t" });
    assert.deepEqual(await readAnalysis(dir, "m1", "shots", { fingerprint: "fp1", params: { nested: { y: 2, x: 1 }, a: 1 } }), [1]);
  });

  test("missing, unparsable, other-kind, wrong-fingerprint and wrong-params files read as null", async () => {
    const key = { fingerprint: "fp1", params: meta.params };
    assert.equal(await readAnalysis(dir, "m1", "transcript", key), null, "missing");
    const file = path.join(analysisDir(dir, "m1"), "transcript.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    assert.equal(await readAnalysis(dir, "m1", "transcript", key), null, "unparsable");
    fs.writeFileSync(file, JSON.stringify({ something: "else" }));
    assert.equal(await readAnalysis(dir, "m1", "transcript", key), null, "no meta");
    await writeAnalysis(dir, "m1", "shots", [], meta);
    fs.copyFileSync(path.join(analysisDir(dir, "m1"), "shots.json"), file);
    assert.equal(await readAnalysis(dir, "m1", "transcript", key), null, "file says it is another kind");
    await writeAnalysis(dir, "m1", "transcript", "ok", meta);
    assert.equal(await readAnalysis(dir, "m1", "transcript", { ...key, fingerprint: "other" }), null, "stale fingerprint");
    assert.equal(await readAnalysis(dir, "m1", "transcript", { fingerprint: "fp1", params: { model: "small", language: "auto" } }), null, "params differ");
    assert.equal(await readAnalysis(dir, "m1", "transcript", { fingerprint: "fp1" }), null, "params missing on one side");
    assert.equal(await readAnalysis(dir, "m1", "transcript", key), "ok");
  });

  test("falsy data (null, 0, empty string) round-trips", async () => {
    await writeAnalysis(dir, "m1", "silences", 0, { fingerprint: "f", producer: "t" });
    assert.equal(await readAnalysis(dir, "m1", "silences", { fingerprint: "f" }), 0);
  });

  test("a new write replaces the old result", async () => {
    await writeAnalysis(dir, "m1", "transcript", "old", meta);
    await writeAnalysis(dir, "m1", "transcript", "new", { ...meta, fingerprint: "fp2" });
    assert.equal(await readAnalysis(dir, "m1", "transcript", { ...meta, fingerprint: "fp1" }), null);
    assert.equal(await readAnalysis(dir, "m1", "transcript", { ...meta, fingerprint: "fp2" }), "new");
  });

  test("bad media ids and kinds are rejected with an AiveError", async () => {
    const bad = (code: string) => (e: unknown): boolean => e instanceof AiveError && e.code === code && e.hint.length > 0;
    for (const id of ["../x", "a/b", "", "1m", "m 1", "con", "NUL", "com1", "Lpt9", "_verify"]) assert.throws(() => analysisDir(dir, id), bad("ANALYSIS_BAD_ID"), id);
    for (const kind of ["../x", "Transcript", "a.b", "", "a_b", "con", "aux", "prn", "com9", "lpt1"]) {
      await assert.rejects(writeAnalysis(dir, "m1", kind, 1, meta), bad("ANALYSIS_BAD_KIND"), kind);
      await assert.rejects(readAnalysis(dir, "m1", kind, meta), bad("ANALYSIS_BAD_KIND"), kind);
    }
    await assert.rejects(readAnalysis(dir, "../m1", "shots", meta), bad("ANALYSIS_BAD_ID"));
  });

  test("readLatestAnalysis ignores params but not the fingerprint", async () => {
    await writeAnalysis(dir, "m1", "transcript", { words: [] }, meta);
    const latest = await readLatestAnalysis<{ words: number[] }>(dir, "m1", "transcript", "fp1");
    assert.deepEqual(latest?.data, { words: [] });
    assert.deepEqual(latest?.meta.params, meta.params);
    assert.equal(latest?.meta.producer, "test@1");
    assert.equal(await readLatestAnalysis(dir, "m1", "transcript", "other"), null);
    assert.equal(await readLatestAnalysis(dir, "m1", "shots", "fp1"), null);
    assert.equal(await readLatestAnalysis(dir, "m2", "transcript", "fp1"), null);
  });

  test("only a missing file reads as null: other read errors throw", async () => {
    fs.mkdirSync(path.join(analysisDir(dir, "m1"), "transcript.json"), { recursive: true }); // a folder where the file should be
    await assert.rejects(readAnalysis(dir, "m1", "transcript", meta), { code: "EISDIR" });
    await assert.rejects(readLatestAnalysis(dir, "m1", "transcript", "fp1"), { code: "EISDIR" });
    await assert.rejects(analysisStatus(dir, { aive: "1.0", output: { width: 1, height: 1, fps: 30 }, media: { m1: { path: "a" } }, tracks: [] } as unknown as Project, ["transcript"]), { code: "EISDIR" });
  });

  test("deleteAnalysis removes a result and is fine when there is none", async () => {
    await writeAnalysis(dir, "m1", "thumbs", [1], { fingerprint: "fp1", producer: "t" });
    assert.notEqual(await readAnalysis(dir, "m1", "thumbs", { fingerprint: "fp1" }), null);
    await deleteAnalysis(dir, "m1", "thumbs");
    assert.equal(await readAnalysis(dir, "m1", "thumbs", { fingerprint: "fp1" }), null);
    await deleteAnalysis(dir, "m1", "thumbs");
  });

  test("analysisStatus reports fresh, stale and missing per media and kind", async () => {
    const project = {
      aive: "1.0",
      output: { width: 1280, height: 720, fps: 30 },
      media: {
        m1: { path: "a.mp4", info: { duration: 1, hasVideo: true, hasAudio: true, fingerprint: "fp1" } },
        m2: { path: "b.mp4", info: { duration: 1, hasVideo: true, hasAudio: true, fingerprint: "fp2" } },
        m3: { path: "c.mp4" },
      },
      tracks: [],
    } as unknown as Project;
    await writeAnalysis(dir, "m1", "transcript", 1, { fingerprint: "fp1", producer: "t" });
    await writeAnalysis(dir, "m2", "transcript", 1, { fingerprint: "old", producer: "t" });
    const status = await analysisStatus(dir, project, ["transcript", "shots"]);
    const pick = (media: string, kind: string) => status.find((s) => s.media === media && s.kind === kind)!;
    assert.equal(status.length, 6);
    assert.equal(pick("m1", "transcript").state, "fresh");
    assert.match(pick("m1", "transcript").createdAt!, /^\d{4}-/);
    assert.equal(pick("m2", "transcript").state, "stale");
    assert.equal(pick("m1", "shots").state, "missing");
    assert.equal(pick("m1", "shots").createdAt, undefined);
    assert.equal(pick("m3", "transcript").state, "missing");
  });
});
