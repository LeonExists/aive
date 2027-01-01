/**
 * Tests for packages/aive/src/core/settings.ts (TDD — written before the implementation).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  loadSettings,
  setSetting,
  unsetSetting,
  explainSetting,
  coerceSetting,
  CORE_SETTINGS,
  checkSettingDefs,
} from "../../src/core/settings.ts";
import { AiveError } from "../../src/core/errors.ts";

/** Create a fresh AIVE_HOME temp dir and override the env var. Returns cleanup fn. */
function makeTmpHome(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-settings-"));
  const original = process.env["AIVE_HOME"];
  process.env["AIVE_HOME"] = dir;
  return {
    dir,
    cleanup() {
      if (original === undefined) {
        delete process.env["AIVE_HOME"];
      } else {
        process.env["AIVE_HOME"] = original;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Create a temp project dir with `.aive/` folder. Returns cleanup fn. */
function makeTmpProject(): { dir: string; dotAive: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-proj-"));
  const dotAive = path.join(dir, ".aive");
  fs.mkdirSync(dotAive);
  return {
    dir,
    dotAive,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ─── CORE_SETTINGS ───────────────────────────────────────────────────────────

test("CORE_SETTINGS: contains the required keys", () => {
  const keys = CORE_SETTINGS.map((s) => s.key);
  for (const expected of [
    "preview.enabled",
    "preview.proxyHeight",
    "preview.port",
    "render.encoder",
    "render.codec",
    "render.quality",
    "render.threads",
    "render.segmentSeconds",
    "frames.width",
    "workflow.roughCutFirst",
    "plugins.enabled",
  ]) {
    assert.ok(keys.includes(expected), `missing key: ${expected}`);
  }
});

test("CORE_SETTINGS: Phase 2 vision and transcript settings", () => {
  const def = (key: string) => CORE_SETTINGS.find((s) => s.key === key)!;
  assert.deepEqual(
    ["vision.baseFps", "vision.zoomFps", "vision.cellWidth", "vision.grid", "vision.tokenBudget", "vision.sceneThreshold", "transcript.enabled", "transcript.model", "transcript.language", "transcript.chunkSeconds"].map((k) => def(k).default),
    [0.1, 4, 320, "4x4", 20000, 10, true, "base", "auto", 600],
  );
  assert.deepEqual([def("vision.baseFps").min, def("vision.baseFps").max, def("vision.zoomFps").min, def("vision.zoomFps").max], [0.01, 2, 1, 10]);
  assert.deepEqual([def("vision.cellWidth").min, def("vision.cellWidth").max, def("vision.cellWidth").integer], [96, 960, true]);
  assert.deepEqual([def("vision.tokenBudget").min, def("vision.tokenBudget").max, def("vision.sceneThreshold").min, def("vision.sceneThreshold").max], [1000, 200000, 1, 100]);
  assert.deepEqual([def("transcript.chunkSeconds").min, def("transcript.chunkSeconds").max], [60, 3600]);
  assert.deepEqual(def("transcript.model").enum, ["tiny", "tiny.en", "base", "base.en", "small", "small.en", "medium", "medium.en", "large-v3-turbo"]);
});

test("CORE_SETTINGS: vision.grid only accepts COLSxROWS with 1 to 8 each (commands and settings files)", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    const def = CORE_SETTINGS.find((d) => d.key === "vision.grid")!;
    for (const ok of ["1x1", "4x4", "8x2"]) assert.equal(coerceSetting(def, ok), ok);
    for (const bad of ["0x4", "9x1", "4x", "4 x 4", "4x4x4", "ab", ""]) {
      assert.throws(() => coerceSetting(def, bad), (e: unknown) => e instanceof AiveError && /vision\.grid|expected form/.test(e.message), bad);
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ vision: { grid: bad } }));
      assert.throws(() => loadSettings(), (e: unknown) => e instanceof AiveError && e.code === "SETTINGS_FILE_INVALID" && /vision\.grid/.test(e.message), bad);
    }
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ vision: { grid: "3x2" } }));
    assert.equal(loadSettings().get("vision.grid"), "3x2");
  } finally {
    cleanup();
  }
});

test("CORE_SETTINGS: every def has a non-empty explain", () => {
  for (const def of CORE_SETTINGS) {
    assert.ok(def.explain.trim().length > 0, `empty explain for ${def.key}`);
  }
});

// ─── loadSettings defaults ───────────────────────────────────────────────────

test("loadSettings: returns defaults when no settings files exist", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    assert.equal(s.resolve("preview.enabled").value, true);
    assert.equal(s.resolve("preview.enabled").source, "default");
    assert.equal(s.resolve("render.encoder").value, "auto");
    assert.equal(s.resolve("render.threads").value, 0);
  } finally {
    cleanup();
  }
});

test("loadSettings: get() returns the resolved value", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    assert.equal(s.get("render.codec"), "h264");
  } finally {
    cleanup();
  }
});

test("loadSettings: all() returns at least one entry per CORE_SETTINGS key", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    const keys = s.all().map((r) => r.key);
    for (const def of CORE_SETTINGS) {
      assert.ok(keys.includes(def.key), `all() missing: ${def.key}`);
    }
  } finally {
    cleanup();
  }
});

// ─── Precedence ──────────────────────────────────────────────────────────────

test("loadSettings: global overrides default", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ preview: { enabled: false } })
    );
    const s = loadSettings();
    const r = s.resolve("preview.enabled");
    assert.equal(r.value, false);
    assert.equal(r.source, "global");
  } finally {
    cleanup();
  }
});

test("loadSettings: project overrides global overrides default", () => {
  const { dir, cleanup } = makeTmpHome();
  const proj = makeTmpProject();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ preview: { enabled: false } })
    );
    fs.writeFileSync(
      path.join(proj.dotAive, "settings.json"),
      JSON.stringify({ preview: { enabled: true } })
    );
    const s = loadSettings({ projectDir: proj.dir });
    const r = s.resolve("preview.enabled");
    assert.equal(r.value, true);
    assert.equal(r.source, "project");
  } finally {
    proj.cleanup();
    cleanup();
  }
});

test("loadSettings: non-overridden keys still resolve from global", () => {
  const { dir, cleanup } = makeTmpHome();
  const proj = makeTmpProject();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ render: { codec: "h265" } })
    );
    // project only overrides encoder
    fs.writeFileSync(
      path.join(proj.dotAive, "settings.json"),
      JSON.stringify({ render: { encoder: "cpu" } })
    );
    const s = loadSettings({ projectDir: proj.dir });
    assert.equal(s.resolve("render.encoder").source, "project");
    assert.equal(s.resolve("render.codec").source, "global");
    assert.equal(s.resolve("render.quality").source, "default");
  } finally {
    proj.cleanup();
    cleanup();
  }
});

// ─── Unknown keys ─────────────────────────────────────────────────────────────

test("loadSettings: unknownKeys() reports keys from files that match no def", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ nosuchgroup: { nosuchkey: 42 } })
    );
    const s = loadSettings();
    const uk = s.unknownKeys();
    assert.ok(uk.includes("nosuchgroup.nosuchkey"), `expected unknown key, got: ${uk.join(", ")}`);
  } finally {
    cleanup();
  }
});

test("loadSettings: unknown file keys do not throw and are not returned by get()", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ zzz: { unk: "val" } })
    );
    const s = loadSettings();
    // Known key still works
    assert.equal(s.get("render.codec"), "h264");
  } finally {
    cleanup();
  }
});

// ─── Error cases: file problems ───────────────────────────────────────────────

test("loadSettings: malformed JSON in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), "{ not valid JSON }");
    assert.throws(
      () => loadSettings(),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTINGS_FILE_INVALID");
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("loadSettings: wrong type in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    // preview.enabled must be boolean, not a string
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ preview: { enabled: "not-a-bool" } })
    );
    assert.throws(
      () => loadSettings(),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTINGS_FILE_INVALID");
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("loadSettings: malformed JSON in project file → SETTINGS_FILE_INVALID", () => {
  const { cleanup: cleanHome } = makeTmpHome();
  const proj = makeTmpProject();
  try {
    fs.writeFileSync(path.join(proj.dotAive, "settings.json"), "BAD JSON");
    assert.throws(
      () => loadSettings({ projectDir: proj.dir }),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTINGS_FILE_INVALID");
        return true;
      }
    );
  } finally {
    proj.cleanup();
    cleanHome();
  }
});

// ─── Error cases: unknown key access ─────────────────────────────────────────

test("settings.get: unknown key → SETTING_UNKNOWN with didYouMean suggestion", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    assert.throws(
      () => s.get("render.encodr"),  // typo of render.encoder
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTING_UNKNOWN");
        // The message must contain the suggestion
        assert.ok(
          err.message.includes("render.encoder"),
          `expected suggestion in message, got: ${err.message}`
        );
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("settings.resolve: unknown key → SETTING_UNKNOWN", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    assert.throws(
      () => s.resolve("completely.unknown"),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTING_UNKNOWN");
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

// ─── File constraint violations (issue 2) ────────────────────────────────────

test("loadSettings: enum violation in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ render: { encoder: "badvalue" } }));
    assert.throws(() => loadSettings(),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

test("loadSettings: min violation in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ preview: { proxyHeight: 50 } })); // min 144
    assert.throws(() => loadSettings(),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

test("loadSettings: max violation in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ preview: { proxyHeight: 9999 } })); // max 2160
    assert.throws(() => loadSettings(),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

test("loadSettings: integer violation in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ preview: { proxyHeight: 540.5 } }));
    assert.throws(() => loadSettings(),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

test("loadSettings: enum violation in project file → SETTINGS_FILE_INVALID", () => {
  const { cleanup: cleanHome } = makeTmpHome();
  const proj = makeTmpProject();
  try {
    fs.writeFileSync(path.join(proj.dotAive, "settings.json"), JSON.stringify({ render: { codec: "flv" } }));
    assert.throws(() => loadSettings({ projectDir: proj.dir }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { proj.cleanup(); cleanHome(); }
});

test("setSetting: works on a file with an enum violation (does not call loadSettings)", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ render: { encoder: "badvalue" } }));
    setSetting("render.codec", "h265", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, Record<string, string>>;
    assert.equal(written["render"]?.["encoder"], "badvalue"); // left unchanged
    assert.equal(written["render"]?.["codec"], "h265");       // new key written
  } finally { cleanup(); }
});

test("unsetSetting: works on a file with an enum violation", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ render: { encoder: "badvalue", codec: "h265" } }));
    unsetSetting("render.codec", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, Record<string, string>>;
    assert.equal(written["render"]?.["encoder"], "badvalue"); // left unchanged
    assert.equal(written["render"]?.["codec"], undefined);    // removed
  } finally { cleanup(); }
});

// ─── Mutation safety (issue 3) ────────────────────────────────────────────────

test("loadSettings: mutating the returned string[] does not affect subsequent calls", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    const plugins = s.get("plugins.enabled") as string[];
    plugins.push("hacked");
    const plugins2 = s.get("plugins.enabled") as string[];
    assert.ok(!plugins2.includes("hacked"), "mutation must not persist across get() calls");
  } finally { cleanup(); }
});

test("loadSettings: mutating the returned string[] does not change the CORE_SETTINGS default", () => {
  const { cleanup } = makeTmpHome();
  try {
    const s = loadSettings();
    const plugins = s.get("plugins.enabled") as string[];
    const originalLength = plugins.length;
    plugins.push("hacked");
    const s2 = loadSettings();
    const plugins2 = s2.get("plugins.enabled") as string[];
    assert.equal(plugins2.length, originalLength, "CORE_SETTINGS default must not be mutated");
  } finally { cleanup(); }
});

// ─── Non-object file root (issue 4) ──────────────────────────────────────────

test("setSetting: file with array root → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), "[]");
    assert.throws(() => setSetting("render.encoder", "cpu", { scope: "global" }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

test("setSetting: file with numeric root → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), "42");
    assert.throws(() => setSetting("render.encoder", "cpu", { scope: "global" }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

// ─── Flat dotted keys (issue 8) ───────────────────────────────────────────────

test("loadSettings: flat dotted key in global file → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ "render.encoder": "auto" }));
    assert.throws(() => loadSettings(),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { cleanup(); }
});

// ─── integer constraint (issue 7) ────────────────────────────────────────────

test("coerceSetting: integer=true rejects float values", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!; // integer: true
  assert.throws(() => coerceSetting(def, 540.5),
    (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_INVALID"); return true; });
  assert.throws(() => coerceSetting(def, "540.5"),
    (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_INVALID"); return true; });
  assert.equal(coerceSetting(def, 540), 540);
  assert.equal(coerceSetting(def, "540"), 540);
});

test("explainSetting: returns min and max fields", () => {
  const { cleanup } = makeTmpHome();
  try {
    const r = explainSetting("preview.proxyHeight");
    assert.equal(r.min, 144);
    assert.equal(r.max, 2160);
  } finally { cleanup(); }
});

// ─── Missing tests ────────────────────────────────────────────────────────────

test("setSetting: unknown key → SETTING_UNKNOWN", () => {
  const { cleanup } = makeTmpHome();
  try {
    assert.throws(() => setSetting("no.such.key", "val", { scope: "global" }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_UNKNOWN"); return true; });
  } finally { cleanup(); }
});

test("unsetSetting: unknown key → SETTING_UNKNOWN", () => {
  const { cleanup } = makeTmpHome();
  try {
    assert.throws(() => unsetSetting("no.such.key", { scope: "global" }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_UNKNOWN"); return true; });
  } finally { cleanup(); }
});

test("extraDefs: duplicate keys within extraDefs → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [
      { key: "myplugin.foo", type: "string" as const, default: "a", explain: "First." },
      { key: "myplugin.foo", type: "string" as const, default: "b", explain: "Duplicate." },
    ];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

test("loadSettings: wrong type in project file → SETTINGS_FILE_INVALID", () => {
  const { cleanup: cleanHome } = makeTmpHome();
  const proj = makeTmpProject();
  try {
    fs.writeFileSync(path.join(proj.dotAive, "settings.json"),
      JSON.stringify({ render: { threads: "not-a-number" } }));
    assert.throws(() => loadSettings({ projectDir: proj.dir }),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTINGS_FILE_INVALID"); return true; });
  } finally { proj.cleanup(); cleanHome(); }
});

test("unsetSetting: prunes empty parent objects", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ render: { encoder: "nvenc" } }));
    unsetSetting("render.encoder", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
    assert.equal(written["render"], undefined, "empty 'render' object must be pruned");
  } finally { cleanup(); }
});

test("extraDefs: default violating min → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [{ key: "myplugin.level", type: "number" as const, default: -1, min: 0, explain: "A level." }];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

// ─── Follow-up 1: mergedDefs extra validation ─────────────────────────────────

test("extraDefs: default of wrong type → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [{ key: "myplugin.foo", type: "number" as const, default: "not-a-number", explain: "." }];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

test("extraDefs: Infinity default for number type → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [{ key: "myplugin.foo", type: "number" as const, default: Infinity, explain: "." }];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

test("extraDefs: invalid key shapes → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    for (const badKey of ["1badkey", ".start", "has space", "a..b", ""]) {
      const extra = [{ key: badKey, type: "string" as const, default: "v", explain: "." }];
      assert.throws(() => loadSettings({ extraDefs: extra }),
        (err: unknown) => { assert.ok(err instanceof AiveError); return true; },
        `should reject key: "${badKey}"`);
    }
  } finally { cleanup(); }
});

test("extraDefs: key is a dotted prefix of an existing key → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    // "render" is a prefix of "render.encoder", "render.codec", etc.
    const extra = [{ key: "render", type: "string" as const, default: "v", explain: "." }];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

test("extraDefs: existing key is a prefix of new key → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    // "render.encoder" is a prefix of hypothetical "render.encoder.sub"
    const extra = [{ key: "render.encoder.sub", type: "string" as const, default: "v", explain: "." }];
    assert.throws(() => loadSettings({ extraDefs: extra }),
      (err: unknown) => { assert.ok(err instanceof AiveError); return true; });
  } finally { cleanup(); }
});

// ─── Follow-up 2: deepSet on non-object intermediate ─────────────────────────

test("setSetting: intermediate value is not an object → SETTINGS_FILE_INVALID", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ render: 5 }));
    assert.throws(() => setSetting("render.encoder", "cpu", { scope: "global" }),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTINGS_FILE_INVALID");
        return true;
      });
  } finally { cleanup(); }
});

// ─── Follow-up 3: atomic write cleanup ───────────────────────────────────────

test("setSetting: no temp file remains after successful write", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    setSetting("render.encoder", "cpu", { scope: "global" });
    const files = fs.readdirSync(dir);
    const tempFiles = files.filter((f) => f.startsWith(".settings.json.tmp-"));
    assert.equal(tempFiles.length, 0, "no temp files must remain after success");
  } finally { cleanup(); }
});

// ─── Follow-up 4: decimal number parsing ─────────────────────────────────────

test("coerceSetting: number rejects hex, binary and underscore notation", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  for (const bad of ["0x10", "0b1", "0o7", "1_0"]) {
    assert.throws(() => coerceSetting(def, bad),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTING_INVALID");
        return true;
      },
      `should reject "${bad}"`);
  }
});

test("coerceSetting: number accepts scientific notation", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!; // min 144 max 2160
  assert.equal(coerceSetting(def, "1e3"), 1000);
  assert.equal(coerceSetting(def, "1.5e2"), 150);
});

// ─── Blocker: coerceNumber rejects Infinity/NaN/empty (issue 1) ──────────────

test("coerceSetting: number rejects Infinity, -Infinity and NaN as number values", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  for (const bad of [Infinity, -Infinity, NaN]) {
    assert.throws(() => coerceSetting(def, bad),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_INVALID"); return true; },
      `should reject ${bad}`);
  }
});

test("coerceSetting: number rejects empty, whitespace, Infinity and -Infinity strings", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  for (const bad of ["", "  ", "Infinity", "-Infinity", "NaN"]) {
    assert.throws(() => coerceSetting(def, bad),
      (err: unknown) => { assert.ok(err instanceof AiveError); assert.equal(err.code, "SETTING_INVALID"); return true; },
      `should reject string "${bad}"`);
  }
});

// ─── coerceSetting ────────────────────────────────────────────────────────────

test("coerceSetting: boolean from string true/false/yes/no/on/off/1/0", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.enabled")!;
  assert.equal(coerceSetting(def, "true"), true);
  assert.equal(coerceSetting(def, "false"), false);
  assert.equal(coerceSetting(def, "yes"), true);
  assert.equal(coerceSetting(def, "no"), false);
  assert.equal(coerceSetting(def, "on"), true);
  assert.equal(coerceSetting(def, "off"), false);
  assert.equal(coerceSetting(def, "1"), true);
  assert.equal(coerceSetting(def, "0"), false);
  assert.equal(coerceSetting(def, true), true);
  assert.equal(coerceSetting(def, false), false);
});

test("coerceSetting: boolean from invalid string → SETTING_INVALID", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.enabled")!;
  assert.throws(
    () => coerceSetting(def, "maybe"),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "SETTING_INVALID");
      return true;
    }
  );
});

test("coerceSetting: number from numeric string", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  assert.equal(coerceSetting(def, "720"), 720);
  assert.equal(coerceSetting(def, 540), 540);
});

test("coerceSetting: number rejects NaN string → SETTING_INVALID", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  assert.throws(
    () => coerceSetting(def, "not-a-number"),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "SETTING_INVALID");
      return true;
    }
  );
});

test("coerceSetting: number below min → SETTING_INVALID", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!; // min 144
  assert.throws(
    () => coerceSetting(def, 100),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "SETTING_INVALID");
      return true;
    }
  );
});

test("coerceSetting: number above max → SETTING_INVALID", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!; // max 2160
  assert.throws(
    () => coerceSetting(def, 9999),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "SETTING_INVALID");
      return true;
    }
  );
});

test("coerceSetting: number at boundary values is accepted", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "preview.proxyHeight")!;
  assert.equal(coerceSetting(def, 144), 144);
  assert.equal(coerceSetting(def, 2160), 2160);
});

test("coerceSetting: string enum accepted value passes through", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "render.encoder")!;
  assert.equal(coerceSetting(def, "nvenc"), "nvenc");
  assert.equal(coerceSetting(def, "auto"), "auto");
  assert.equal(coerceSetting(def, "cpu"), "cpu");
});

test("coerceSetting: string enum invalid value → SETTING_INVALID", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "render.encoder")!;
  assert.throws(
    () => coerceSetting(def, "badvalue"),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "SETTING_INVALID");
      return true;
    }
  );
});

test("coerceSetting: string[] from comma-separated trims and drops empty items", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "plugins.enabled")!;
  const result = coerceSetting(def, "cut, zoom-pan, , audio") as string[];
  assert.deepEqual(result, ["cut", "zoom-pan", "audio"]);
});

test("coerceSetting: string[] from JSON array string", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "plugins.enabled")!;
  const result = coerceSetting(def, '["cut","zoom-pan"]') as string[];
  assert.deepEqual(result, ["cut", "zoom-pan"]);
});

test("coerceSetting: string[] from actual array passes through", () => {
  const def = CORE_SETTINGS.find((s) => s.key === "plugins.enabled")!;
  const result = coerceSetting(def, ["cut", "audio"]) as string[];
  assert.deepEqual(result, ["cut", "audio"]);
});

// ─── setSetting ───────────────────────────────────────────────────────────────

test("setSetting: writes to global settings and preserves other keys", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ render: { codec: "h265" } })
    );
    setSetting("render.encoder", "nvenc", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, Record<string, string>>;
    assert.equal(written["render"]?.["encoder"], "nvenc");
    assert.equal(written["render"]?.["codec"], "h265"); // preserved
  } finally {
    cleanup();
  }
});

test("setSetting: creates the settings file if it does not exist (global)", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    setSetting("render.encoder", "cpu", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, Record<string, string>>;
    assert.equal(written["render"]?.["encoder"], "cpu");
  } finally {
    cleanup();
  }
});

test("setSetting: writes to project settings and creates .aive dir if needed", () => {
  const { cleanup: cleanHome } = makeTmpHome();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "aive-proj-"));
  try {
    setSetting("render.encoder", "cpu", { scope: "project", projectDir });
    const settingsFile = path.join(projectDir, ".aive", "settings.json");
    const written = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, Record<string, string>>;
    assert.equal(written["render"]?.["encoder"], "cpu");
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    cleanHome();
  }
});

test("setSetting: project scope without projectDir → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    assert.throws(
      () => setSetting("render.encoder", "cpu", { scope: "project" }),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("setSetting: writes 2-space JSON with trailing newline", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    setSetting("render.encoder", "cpu", { scope: "global" });
    const raw = fs.readFileSync(path.join(dir, "settings.json"), "utf8");
    assert.ok(raw.endsWith("\n"), "file must end with a newline");
    // 2-space indent means the file contains "  " indentation
    assert.ok(raw.includes('  "encoder"'), "file must use 2-space indent");
  } finally {
    cleanup();
  }
});

test("setSetting: returns a ResolvedSetting", () => {
  const { cleanup } = makeTmpHome();
  try {
    const r = setSetting("render.encoder", "nvenc", { scope: "global" });
    assert.equal(r.key, "render.encoder");
    assert.equal(r.value, "nvenc");
    assert.equal(r.source, "global");
    assert.ok(r.def !== undefined);
  } finally {
    cleanup();
  }
});

// ─── unsetSetting ────────────────────────────────────────────────────────────

test("unsetSetting: removes key from settings file and preserves siblings", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ render: { encoder: "nvenc", codec: "h265" } })
    );
    unsetSetting("render.encoder", { scope: "global" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) as Record<string, Record<string, unknown>>;
    assert.equal(written["render"]?.["encoder"], undefined);
    assert.equal(written["render"]?.["codec"], "h265");
  } finally {
    cleanup();
  }
});

test("unsetSetting: does nothing when file does not exist", () => {
  const { cleanup } = makeTmpHome();
  try {
    // Should not throw
    unsetSetting("render.encoder", { scope: "global" });
  } finally {
    cleanup();
  }
});

// ─── explainSetting ──────────────────────────────────────────────────────────

test("explainSetting: returns all expected fields for a known key", () => {
  const { cleanup } = makeTmpHome();
  try {
    const r = explainSetting("render.encoder");
    assert.equal(r.key, "render.encoder");
    assert.ok(r.explain.length > 0);
    assert.equal(r.type, "string");
    assert.equal(r.default, "auto");
    assert.ok(Array.isArray(r.allowed));
    assert.ok((r.allowed as string[]).includes("nvenc"));
    assert.equal(r.value, "auto");
    assert.equal(r.source, "default");
  } finally {
    cleanup();
  }
});

test("explainSetting: unknown key → SETTING_UNKNOWN", () => {
  const { cleanup } = makeTmpHome();
  try {
    assert.throws(
      () => explainSetting("no.such.key"),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        assert.equal(err.code, "SETTING_UNKNOWN");
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("explainSetting: source reflects current override", () => {
  const { dir, cleanup } = makeTmpHome();
  try {
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({ render: { encoder: "videotoolbox" } })
    );
    const r = explainSetting("render.encoder");
    assert.equal(r.value, "videotoolbox");
    assert.equal(r.source, "global");
  } finally {
    cleanup();
  }
});

// ─── extraDefs ────────────────────────────────────────────────────────────────

test("extraDefs: custom plugin settings are accessible", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [
      {
        key: "myplugin.foo",
        type: "string" as const,
        default: "bar",
        explain: "A test plugin setting.",
      },
    ];
    const s = loadSettings({ extraDefs: extra });
    assert.equal(s.get("myplugin.foo"), "bar");
    assert.equal(s.resolve("myplugin.foo").source, "default");
  } finally {
    cleanup();
  }
});

test("extraDefs: duplicate key with CORE_SETTINGS → AiveError", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [
      {
        key: "render.encoder",
        type: "string" as const,
        default: "auto",
        explain: "Duplicate of a core setting.",
      },
    ];
    assert.throws(
      () => loadSettings({ extraDefs: extra }),
      (err: unknown) => {
        assert.ok(err instanceof AiveError);
        return true;
      }
    );
  } finally {
    cleanup();
  }
});

test("extraDefs: setSetting and explainSetting accept plugin defs", () => {
  const { cleanup } = makeTmpHome();
  try {
    const extra = [
      {
        key: "myplugin.level",
        type: "number" as const,
        default: 5,
        min: 1,
        max: 10,
        explain: "A numeric plugin setting.",
      },
    ];
    const r = setSetting("myplugin.level", "7", { scope: "global", extraDefs: extra });
    assert.equal(r.value, 7);

    const ex = explainSetting("myplugin.level", { extraDefs: extra });
    assert.equal(ex.value, 7);
    assert.equal(ex.source, "global");
  } finally {
    cleanup();
  }
});

test("pattern: anchored to the whole value, validated when the plugin's defs are checked", () => {
  const def = (pattern: string, dflt = "4x4") => ({ key: "p.grid", type: "string" as const, default: dflt, explain: "x", pattern });
  assert.equal(coerceSetting(def("[1-8]x[1-8]"), "4x4"), "4x4");
  for (const bad of ["a4x4", "4x4b", "4x4\n4x4", "44x4"]) assert.throws(() => coerceSetting(def("[1-8]x[1-8]"), bad), AiveError, bad);
  assert.equal(coerceSetting(def("a|b", "a"), "b"), "b");
  assert.throws(() => coerceSetting(def("a|b", "a"), "ab"), AiveError, "alternation must not escape the anchors");
  assert.throws(() => checkSettingDefs([def("[1-8x")]), (e: unknown) => e instanceof AiveError && e.code === "SETTING_INVALID" && /regular expression/.test(e.message));
  assert.throws(() => checkSettingDefs([def("[1-8]x[1-8]", "nope")]), (e: unknown) => e instanceof AiveError && /default/i.test(e.message));
  assert.throws(() => checkSettingDefs([{ key: "p.n", type: "number", default: 1, explain: "x", pattern: "1" }]), (e: unknown) => e instanceof AiveError && /pattern/.test(e.message));
  assert.doesNotThrow(() => checkSettingDefs([def("[1-8]x[1-8]")]));
});
