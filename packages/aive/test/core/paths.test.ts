/**
 * Tests for packages/aive/src/core/paths.ts (TDD — written before the implementation).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { aiveHome, globalPaths, projectPaths, findProjectDir } from "../../src/core/paths.ts";
import { AiveError } from "../../src/core/errors.ts";

/** Temporarily override `AIVE_HOME`, then restore. */
function withAiveHome(value: string | undefined, fn: () => void): void {
  const original = process.env["AIVE_HOME"];
  if (value === undefined) {
    delete process.env["AIVE_HOME"];
  } else {
    process.env["AIVE_HOME"] = value;
  }
  try {
    fn();
  } finally {
    if (original === undefined) {
      delete process.env["AIVE_HOME"];
    } else {
      process.env["AIVE_HOME"] = original;
    }
  }
}

test("aiveHome: uses AIVE_HOME env when set to a non-empty value", () => {
  withAiveHome("/custom/aive-home", () => {
    assert.equal(aiveHome(), "/custom/aive-home");
  });
});

test("aiveHome: falls back to ~/.aive when AIVE_HOME is not set", () => {
  withAiveHome(undefined, () => {
    assert.equal(aiveHome(), path.join(os.homedir(), ".aive"));
  });
});

test("aiveHome: ignores empty AIVE_HOME and returns the default", () => {
  withAiveHome("", () => {
    assert.equal(aiveHome(), path.join(os.homedir(), ".aive"));
  });
});

test("globalPaths: all keys are present and rooted at aiveHome()", () => {
  withAiveHome("/test/aive-home", () => {
    const p = globalPaths();
    assert.equal(p.home, "/test/aive-home");
    assert.equal(p.bin, path.join("/test/aive-home", "bin"));
    assert.equal(p.models, path.join("/test/aive-home", "models"));
    assert.equal(p.plugins, path.join("/test/aive-home", "plugins"));
    assert.equal(p.library, path.join("/test/aive-home", "library"));
    assert.equal(p.styleMd, path.join("/test/aive-home", "style.md"));
    assert.equal(p.settings, path.join("/test/aive-home", "settings.json"));
    assert.equal(p.manifest, path.join("/test/aive-home", "manifest.json"));
    assert.equal(p.cache, path.join("/test/aive-home", "cache"));
  });
});

test("projectPaths: all keys are present and correctly derived from dir", () => {
  const dir = path.join(os.tmpdir(), "aive-proj-test");
  const p = projectPaths(dir);
  const dot = path.join(dir, ".aive");
  const mdDir = path.join(dir, "aive");

  assert.equal(p.dir, dir);
  assert.equal(p.file, path.join(dir, "project.aive.json"));
  assert.equal(p.styleMd, path.join(dir, "style.md"));
  assert.equal(p.mdDir, mdDir);
  assert.equal(p.changelog, path.join(mdDir, "changelog.md"));
  assert.equal(p.media, path.join(dir, "media"));
  assert.equal(p.renders, path.join(dir, "renders"));
  assert.equal(p.dot, dot);
  assert.equal(p.proxies, path.join(dot, "proxies"));
  assert.equal(p.normalized, path.join(dot, "normalized"));
  assert.equal(p.versions, path.join(dot, "versions"));
  assert.equal(p.frames, path.join(dot, "frames"));
  assert.equal(p.renderCache, path.join(dot, "render-cache"));
  assert.equal(p.cursor, path.join(dot, "cursor.json"));
  assert.equal(p.settings, path.join(dot, "settings.json"));
  assert.equal(p.tmp, path.join(dot, "tmp"));
});

test("findProjectDir: finds project.aive.json in the starting directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-paths-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "project.aive.json"), "{}");
    assert.equal(findProjectDir(tmpDir), tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findProjectDir: walks up to find project.aive.json in a parent directory", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-paths-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "project.aive.json"), "{}");
    const subDir = path.join(tmpDir, "sub", "nested");
    fs.mkdirSync(subDir, { recursive: true });
    assert.equal(findProjectDir(subDir), tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findProjectDir: throws PROJECT_NOT_FOUND with helpful hint when no project exists", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-paths-"));
  try {
    assert.throws(
      () => findProjectDir(tmpDir),
      (err: unknown) => {
        assert.ok(err instanceof AiveError, "must be AiveError");
        assert.equal(err.code, "PROJECT_NOT_FOUND");
        assert.ok(err.hint.includes("aive new"), `hint should mention 'aive new', got: ${err.hint}`);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findProjectDir: a directory named project.aive.json is not a valid project (requires isFile)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-paths-"));
  try {
    // Create a *directory* with the project file name — must not be treated as a project.
    fs.mkdirSync(path.join(tmpDir, "project.aive.json"));
    assert.throws(
      () => findProjectDir(tmpDir),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "PROJECT_NOT_FOUND");
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
