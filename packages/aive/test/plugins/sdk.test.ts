/** `createSdk`: every member of the AiveSdk interface is wired to core, and the few functions it owns behave. */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AiveError } from "../../src/core/errors.ts";
import { readProject, writeProject } from "../../src/core/project.ts";
import { newProject } from "../../src/core/scaffold.ts";
import * as edit from "../../src/core/edit.ts";
import { listVersions, saveVersion } from "../../src/core/versions.ts";
import { CORE_VERSION } from "../../src/core/version.ts";
import { createSdk } from "../../src/plugins/sdk.ts";
import { analysisDir } from "../../src/core/analysis.ts";

let root: string;
let dir: string;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-sdk-"));
  dir = await newProject(root, "p");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const sdk = (extra: Partial<Parameters<typeof createSdk>[0]> = {}) => createSdk({ validators: () => [], log: () => undefined, ...extra });

describe("createSdk", () => {
  test("has every member of the interface", () => {
    const a = sdk();
    assert.equal(a.version, CORE_VERSION);
    for (const fn of ["error", "progress", "log", "tool", "whisperModelPath", "suggest.closest", "media.resolvePath", "media.probe", "media.fingerprint", "ffmpeg.binaries", "ffmpeg.run", "ffmpeg.probeJson", "frames.renderTimeline", "frames.renderSource", "frames.renderTimelineImages", "frames.renderSourceImages", "frames.sampleRange", "frames.contactSheets", "frames.encodePng", "analysis.readAnalysis", "analysis.writeAnalysis", "analysis.deleteAnalysis", "analysis.analysisDir", "analysis.analysisStatus", "paths.project", "paths.global", "paths.pluginDir", "project.read", "project.readRaw", "project.write", "project.validate", "project.validationError", "project.saveVersion", "project.isDirty", "project.currentVersion", "project.saveManualEdit"]) {
      const value = fn.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], a);
      assert.equal(typeof value, "function", fn);
    }
    for (const fn of ["clipRange", "resolveClips", "timelineDuration", "activeAt", "activeAtFrame", "clipFrames", "frameAt", "frameCount", "frameTime", "sourceTimeAtFrame", "spans", "formatTime", "parseTime", "parseRange", "canonicalFps"]) {
      assert.equal(typeof (a.timeline as Record<string, unknown>)[fn], "function", `timeline.${fn}`);
    }
    for (const fn of ["trim", "split", "remove", "deleteRange", "move", "pack", "roughCut", "nextClipId"] as const) assert.equal(a.edit[fn], edit[fn], `edit.${fn}`);
    assert.equal(a.analysis.analysisDir(dir, "m1"), analysisDir(dir, "m1"));
  });

  test("error builds an AiveError", () => {
    const err = sdk().error("X_FAILED", "it broke", "try again", { a: 1 });
    assert.ok(err instanceof AiveError);
    assert.deepEqual([err.code, err.message, err.hint, err.details], ["X_FAILED", "it broke", "try again", { a: 1 }]);
  });

  test("log and progress go to the callbacks; progress fraction is clamped", () => {
    const seen: string[] = [];
    const a = sdk({ log: (l) => seen.push(`log ${l}`), progress: (l, f) => seen.push(`progress ${l} ${f}`) });
    a.log("hi");
    a.progress("x", -1);
    a.progress("x", 0.5);
    a.progress("x", 3);
    assert.deepEqual(seen, ["log hi", "progress x 0", "progress x 0.5", "progress x 1"]);
    assert.doesNotThrow(() => createSdk({ validators: () => [] }).progress("x", 1), "progress is optional");
  });

  test("pluginDir creates <project>/.aive/plugins/<plugin> and rejects bad names", async () => {
    const a = sdk();
    const d = await a.paths.pluginDir(dir, "vision-transcript");
    assert.equal(d, path.join(dir, ".aive", "plugins", "vision-transcript"));
    assert.ok(fs.statSync(d).isDirectory());
    assert.equal(await a.paths.pluginDir(dir, "vision-transcript"), d, "idempotent");
    await assert.rejects(a.paths.pluginDir(dir, "../evil"), (e) => e instanceof AiveError && e.code === "PLUGIN_NAME_INVALID");
  });

  test("saveManualEdit: null when clean, saves a described version when valid, VALIDATION_FAILED when not", async () => {
    const a = sdk();
    assert.equal(await a.project.saveManualEdit(dir), null, "nothing changed since the initial version");
    const before = (await listVersions(dir)).length;
    const p = await readProject(dir);
    p.output.fps = 25;
    await writeProject(dir, p);
    const n = await a.project.saveManualEdit(dir);
    assert.equal(n, before + 1);
    const latest = (await listVersions(dir)).at(-1)!;
    assert.equal(latest.source, "auto");
    assert.match(latest.message, /^Manual edit: .*output\.fps 30→25/);
    assert.equal(await a.project.saveManualEdit(dir), null, "already saved");

    const bad = await readProject(dir);
    bad.tracks[0] = { id: "v1", kind: "video", clips: [{ id: "c1", media: "nope", in: 0, out: 1, at: 0 }] };
    await writeProject(dir, bad);
    const count = (await listVersions(dir)).length;
    await assert.rejects(a.project.saveManualEdit(dir), (e) => e instanceof AiveError && e.code === "VALIDATION_FAILED");
    assert.equal((await listVersions(dir)).length, count, "an invalid edit never becomes a version");
    void saveVersion;
  });

  test("project.validate uses the validators the host currently has", async () => {
    let plugins: { name: string; validate?: () => { path: string; problem: string; fix: string; severity: "warning"; source: string }[] }[] = [];
    const a = sdk({ validators: () => plugins });
    const doc = await readProject(dir);
    assert.equal((await a.project.validate(doc)).warnings.length, 0);
    plugins = [{ name: "w", validate: () => [{ path: "(root)", problem: "p", fix: "f", severity: "warning", source: "w" }] }];
    assert.equal((await a.project.validate(doc)).warnings.length, 1);
  });
});
