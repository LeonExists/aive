/**
 * Tests for packages/aive/src/plugins/host.ts (plugin discovery, loading, enable/disable, add).
 * Fixture plugins are generated into temp dirs; AIVE_HOME points at a temp dir per test.
 */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AiveError } from "../../src/core/errors.ts";
import { loadSettings } from "../../src/core/settings.ts";
import { CORE_VERSION } from "../../src/core/version.ts";
import type { Project } from "../../src/core/types.ts";
import {
  BUILTIN_PLUGINS_DIR,
  RESERVED_COMMANDS,
  addPlugin,
  disablePlugin,
  discoverPlugins,
  enablePlugin,
  loadPlugins,
} from "../../src/plugins/host.ts";

/** Module source of a well-behaved plugin with one CLI command and a validate hook. */
const GOOD_MODULE = `
export default {
  cli: [{ name: "greet", summary: "Say hi", usage: "aive greet", run: async () => ({ data: { hi: true }, text: "hi" }) }],
  validate: (project, ctx) => [{ path: "(root)", problem: "seen " + project.aive + " " + String(ctx.setting("plugins.good.level")), fix: "none", severity: "warning", source: "good" }],
};
`;

interface Env {
  root: string;
  builtinDir: string;
  userDir: string;
  home: string;
}

let env: Env;
let savedHome: string | undefined;

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aive-plugins-"));
  env = { root, builtinDir: path.join(root, "builtin"), userDir: path.join(root, "user"), home: path.join(root, "home") };
  fs.mkdirSync(env.builtinDir);
  fs.mkdirSync(env.userDir);
  fs.mkdirSync(env.home);
  savedHome = process.env["AIVE_HOME"];
  process.env["AIVE_HOME"] = env.home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env["AIVE_HOME"];
  else process.env["AIVE_HOME"] = savedHome;
  fs.rmSync(env.root, { recursive: true, force: true });
});

/** Creates plugin folder `<parent>/<name>` with a manifest (overridable) and extra files. */
function makePlugin(
  parent: string,
  name: string,
  opts: { manifest?: Record<string, unknown>; files?: Record<string, string>; main?: string | null } = {},
): string {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { name, version: "1.2.3", core: "^1.0.0", description: `The ${name} plugin`, ...opts.manifest };
  fs.writeFileSync(path.join(dir, "aive-plugin.json"), JSON.stringify(manifest, null, 2));
  if (opts.main !== null) fs.writeFileSync(path.join(dir, "index.ts"), opts.main ?? "export default {};\n");
  for (const [rel, text] of Object.entries(opts.files ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** The full-featured plugin: cli + validate + schema + settings + a skill. */
function makeGood(parent: string, name = "good"): string {
  return makePlugin(parent, name, {
    manifest: { schema: "schema.json", settings: "settings.json", skills: ["skills/good"], hooks: ["cli", "validate"] },
    main: GOOD_MODULE,
    files: {
      "schema.json": JSON.stringify({ type: "object", properties: { plugin: { const: name } } }),
      "settings.json": JSON.stringify([{ key: "level", type: "number", default: 3, min: 0, max: 10, explain: "How much." }]),
      "skills/good/SKILL.md": "# good\n",
    },
  });
}

const opts = (extra: Record<string, unknown> = {}) => ({ builtinDir: env.builtinDir, userDir: env.userDir, ...extra });

const emptyProject = { aive: "1.0" } as unknown as Project;

describe("defaults", () => {
  test("BUILTIN_PLUGINS_DIR is packages/aive/plugins", () => {
    assert.ok(BUILTIN_PLUGINS_DIR.endsWith(path.join("packages", "aive", "plugins")), BUILTIN_PLUGINS_DIR);
    assert.ok(path.isAbsolute(BUILTIN_PLUGINS_DIR));
  });

  test("a missing user dir means no user plugins", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins({ builtinDir: env.builtinDir, userDir: path.join(env.root, "nope"), enabled: [] });
    assert.deepEqual(host.plugins.map((p) => p.name), ["good"]);
  });

  test("userDir and enabled default to AIVE_HOME/plugins and the plugins.enabled setting", async () => {
    makeGood(path.join(env.home, "plugins"), "mine");
    makeGood(env.builtinDir, "other");
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["mine"] } }));
    const host = await loadPlugins({ builtinDir: env.builtinDir });
    assert.equal(host.get("mine")?.state, "enabled");
    assert.equal(host.get("mine")?.source, "user");
    assert.equal(host.get("other")?.state, "disabled");
  });

  test("names in plugins.enabled that match no plugin are ignored", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good", "not-written-yet"] }));
    assert.equal(host.plugins.length, 1);
    assert.equal(host.get("good")?.state, "enabled");
  });
});

describe("loading a good plugin", () => {
  test("registers cli, validator, settings and skills", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    const status = host.get("good")!;
    assert.equal(status.state, "enabled");
    assert.equal(status.version, "1.2.3");
    assert.equal(status.description, "The good plugin");
    assert.equal(status.source, "builtin");
    assert.deepEqual(status.hooks, ["cli", "validate"]);
    assert.ok(path.isAbsolute(status.dir));

    assert.deepEqual(host.commands().map((c) => c.name), ["greet"]);
    assert.deepEqual(await host.commands()[0]!.run([], host.context()), { data: { hi: true }, text: "hi" });

    const [v] = host.validators();
    assert.equal(v!.name, "good");
    assert.deepEqual(v!.schema, { type: "object", properties: { plugin: { const: "good" } } });
    const issues = await v!.validate!(emptyProject);
    assert.match(issues[0]!.problem, /seen 1\.0 3/, "validate gets a context whose setting() resolves plugin settings");

    const defs = host.settingDefs();
    assert.deepEqual(defs.map((d) => d.key), ["plugins.good.level"]);
    assert.equal(defs[0]!.default, 3);
    assert.equal(defs[0]!.max, 10);

    const skills = host.skills();
    assert.deepEqual(skills, [{ plugin: "good", dir: path.join(status.dir, "skills", "good") }]);
  });

  test("an enabled plugin without schema or validate is still a validator entry (its blocks must not be flagged unknown)", async () => {
    makePlugin(env.builtinDir, "plain");
    const host = await loadPlugins(opts({ enabled: ["plain"] }));
    assert.deepEqual(host.validators().map((v) => v.name), ["plain"]);
    assert.equal(host.validators()[0]!.validate, undefined);
  });

  test("user settings for a plugin resolve through the settings system", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { good: { level: 7 } } }));
    const settings = loadSettings({ extraDefs: host.settingDefs() });
    assert.equal(settings.get("plugins.good.level"), 7);
  });

  test("a plugin with no main module and no hooks loads (skills/schema only)", async () => {
    makePlugin(env.builtinDir, "data-only", { main: null });
    const host = await loadPlugins(opts({ enabled: ["data-only"] }));
    assert.equal(host.get("data-only")?.state, "enabled");
  });
});

describe("compatibility", () => {
  test("a core range that does not match is incompatible, with the reason", async () => {
    makePlugin(env.builtinDir, "future", { manifest: { core: "^2.0.0" } });
    const host = await loadPlugins(opts({ enabled: ["future"] }));
    const s = host.get("future")!;
    assert.equal(s.state, "incompatible");
    assert.equal(s.reason, "needs core ^2.0.0, this aive has core 1.0.0");
    assert.deepEqual(host.commands(), []);
  });

  test("coreVersion can be overridden and defaults to CORE_VERSION", async () => {
    makePlugin(env.builtinDir, "future", { manifest: { core: "^2.0.0" } });
    assert.equal((await loadPlugins(opts({ enabled: [], coreVersion: "2.1.0" }))).get("future")?.state, "disabled");
    assert.match((await loadPlugins(opts({ enabled: [] }))).get("future")!.reason!, new RegExp(`core ${CORE_VERSION.replaceAll(".", "\\.")}`));
  });

  test("an incompatible plugin is never imported, even when enabled", async () => {
    const marker = path.join(env.root, "marker-incompat");
    makePlugin(env.builtinDir, "future", {
      manifest: { core: "^2.0.0" },
      main: `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "x"); export default {};`,
    });
    await loadPlugins(opts({ enabled: ["future"] }));
    assert.equal(fs.existsSync(marker), false);
  });
});

describe("broken plugins are marked error, never thrown", () => {
  test("main throws on import", async () => {
    makePlugin(env.builtinDir, "boom", { main: `throw new Error("kaboom at import");` });
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["boom", "good"] }));
    assert.equal(host.get("boom")?.state, "error");
    assert.match(host.get("boom")!.reason!, /kaboom at import/);
    assert.equal(host.get("good")?.state, "enabled", "other plugins still load");
    assert.deepEqual(host.validators().map((v) => v.name), ["good"]);
  });

  test("default export missing or not an object", async () => {
    makePlugin(env.builtinDir, "nodefault", { main: `export const x = 1;` });
    makePlugin(env.builtinDir, "notobj", { main: `export default 42;` });
    const host = await loadPlugins(opts({ enabled: ["nodefault", "notobj"] }));
    assert.match(host.get("nodefault")!.reason!, /default export/);
    assert.match(host.get("notobj")!.reason!, /default export/);
    assert.equal(host.get("nodefault")!.state, "error");
    assert.equal(host.get("notobj")!.state, "error");
  });

  test("malformed cli and validate exports", async () => {
    makePlugin(env.builtinDir, "badcli", { manifest: { hooks: ["cli"] }, main: `export default { cli: [{ name: "x" }] };` });
    makePlugin(env.builtinDir, "badval", { manifest: { hooks: ["validate"] }, main: `export default { validate: "nope" };` });
    const host = await loadPlugins(opts({ enabled: ["badcli", "badval"] }));
    assert.equal(host.get("badcli")!.state, "error");
    assert.match(host.get("badcli")!.reason!, /cli/);
    assert.equal(host.get("badval")!.state, "error");
    assert.match(host.get("badval")!.reason!, /validate/);
  });

  test("manifest hooks and module exports must agree (both directions)", async () => {
    makePlugin(env.builtinDir, "claims-import", { manifest: { hooks: ["import"] }, main: `export default {};` });
    makePlugin(env.builtinDir, "hidden-import", { main: `export default { import: async () => {} };` });
    makePlugin(env.builtinDir, "bad-import", { manifest: { hooks: ["import"] }, main: `export default { import: "nope" };` });
    const hooked = await loadPlugins(opts({ enabled: ["claims-import", "hidden-import", "bad-import"] }));
    for (const n of ["claims-import", "hidden-import", "bad-import"]) assert.equal(hooked.get(n)!.state, "error", n);
    assert.match(hooked.get("claims-import")!.reason!, /"import"/);
    assert.match(hooked.get("hidden-import")!.reason!, /"import"/);
    assert.match(hooked.get("bad-import")!.reason!, /function/);
    makePlugin(env.builtinDir, "claims-cli", { manifest: { hooks: ["cli"] }, main: `export default {};` });
    makePlugin(env.builtinDir, "hidden-cli", {
      main: `export default { cli: [{ name: "sneaky", summary: "s", usage: "u", run: async () => ({ data: 0, text: "" }) }] };`,
    });
    makePlugin(env.builtinDir, "claims-validate", { manifest: { hooks: ["validate"] }, main: `export default {};` });
    makePlugin(env.builtinDir, "hidden-validate", { main: `export default { validate: () => [] };` });
    const host = await loadPlugins(opts({ enabled: ["claims-cli", "hidden-cli", "claims-validate", "hidden-validate"] }));
    for (const n of ["claims-cli", "hidden-cli", "claims-validate", "hidden-validate"]) {
      assert.equal(host.get(n)!.state, "error", n);
      assert.match(host.get(n)!.reason!, /hooks/, n);
    }
    assert.deepEqual(host.commands(), []);
  });

  test("manifest problems: bad name, name != folder, bad version, bad core, unknown hook, missing files", async () => {
    makePlugin(env.builtinDir, "Bad_Name", { manifest: { name: "Bad_Name" } });
    makePlugin(env.builtinDir, "folder-name", { manifest: { name: "other-name" } });
    makePlugin(env.builtinDir, "badversion", { manifest: { version: "one" } });
    makePlugin(env.builtinDir, "badcore", { manifest: { core: "not a range" } });
    makePlugin(env.builtinDir, "badhook", { manifest: { hooks: ["clli"] } });
    makePlugin(env.builtinDir, "noschema", { manifest: { schema: "schema.json" } });
    makePlugin(env.builtinDir, "nosettings", { manifest: { settings: "settings.json" } });
    makePlugin(env.builtinDir, "noskill", { manifest: { skills: ["skills/x"] } });
    makePlugin(env.builtinDir, "nomain", { manifest: { main: "main.ts" }, main: null });
    makePlugin(env.builtinDir, "escape", { manifest: { schema: "../escape.json" } });
    makePlugin(env.builtinDir, "abs-schema", { manifest: { schema: path.join(env.root, "x.json") } });
    makePlugin(env.builtinDir, "abs-main", { manifest: { main: path.join(env.root, "x.ts") } });
    makePlugin(env.builtinDir, "dotdot", { manifest: { schema: ".." } });
    makePlugin(env.builtinDir, "typo", { manifest: { skill: ["a"] } });
    const host = await loadPlugins(opts({ enabled: [] }));
    const reason = (n: string): string => {
      const s = host.get(n);
      assert.equal(s?.state, "error", n);
      return s!.reason!;
    };
    assert.match(reason("Bad_Name"), /name/);
    assert.match(reason("folder-name"), /folder/);
    assert.match(reason("badversion"), /version/);
    assert.match(reason("badcore"), /core/);
    assert.match(reason("badhook"), /hook "clli".*Did you mean `cli`/s);
    assert.match(reason("noschema"), /schema.*schema\.json/s);
    assert.match(reason("nosettings"), /settings.*settings\.json/s);
    assert.match(reason("noskill"), /skills.*skills[\\/]x/s);
    assert.match(reason("nomain"), /main\.ts/);
    assert.match(reason("escape"), /inside the plugin folder/);
    assert.match(reason("abs-schema"), /inside the plugin folder/);
    assert.match(reason("abs-main"), /inside the plugin folder/);
    assert.match(reason("dotdot"), /inside the plugin folder/);
    assert.match(reason("typo"), /unknown field "skill".*Did you mean `skills`/s);
  });

  test("unparseable manifest and a folder without a manifest", async () => {
    const dir = makePlugin(env.builtinDir, "garbled");
    fs.writeFileSync(path.join(dir, "aive-plugin.json"), "{ not json");
    fs.mkdirSync(path.join(env.builtinDir, "empty-folder"));
    fs.mkdirSync(path.join(env.builtinDir, ".hidden"));
    const host = await loadPlugins(opts({ enabled: [] }));
    assert.match(host.get("garbled")!.reason!, /aive-plugin\.json/);
    assert.match(host.get("empty-folder")!.reason!, /aive-plugin\.json/);
    assert.equal(host.get(".hidden"), undefined);
  });

  test("invalid settings file or schema file marks an enabled plugin error", async () => {
    makePlugin(env.builtinDir, "badsettings", {
      manifest: { settings: "s.json" },
      files: { "s.json": JSON.stringify([{ key: "x", type: "number", default: "str", explain: "e" }]) },
    });
    makePlugin(env.builtinDir, "badtype", {
      manifest: { settings: "s.json" },
      files: { "s.json": JSON.stringify([{ key: "x", type: "date", default: 1, explain: "e" }]) },
    });
    makePlugin(env.builtinDir, "dupkeys", {
      manifest: { settings: "s.json" },
      files: { "s.json": JSON.stringify([{ key: "x", type: "number", default: 1, explain: "e" }, { key: "x", type: "number", default: 2, explain: "e" }]) },
    });
    makePlugin(env.builtinDir, "badjsonschema", { manifest: { schema: "s.json" }, files: { "s.json": "{ nope" } });
    const host = await loadPlugins(opts({ enabled: ["badsettings", "badtype", "dupkeys", "badjsonschema"] }));
    assert.match(host.get("badsettings")!.reason!, /plugins\.badsettings\.x|"x"/);
    assert.match(host.get("badtype")!.reason!, /type/);
    assert.match(host.get("dupkeys")!.reason!, /duplicate/i);
    assert.match(host.get("badjsonschema")!.reason!, /schema\.json|s\.json/);
    for (const n of ["badsettings", "badtype", "dupkeys", "badjsonschema"]) assert.equal(host.get(n)!.state, "error", n);
    assert.deepEqual(host.settingDefs(), []);
  });
});

describe("hanging and broken-skill plugins", () => {
  test("a module that never finishes importing is an error after the timeout", async () => {
    makePlugin(env.builtinDir, "hang", { main: `await new Promise(() => {}); export default {};` });
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["hang", "good"], importTimeoutMs: 100 }));
    assert.equal(host.get("hang")?.state, "error");
    assert.match(host.get("hang")!.reason!, /did not finish loading in 0\.1 s/);
    assert.equal(host.get("good")?.state, "enabled");
  });

  test("an error-state plugin contributes nothing, not even its skills or settings", async () => {
    makePlugin(env.builtinDir, "boom", {
      manifest: { skills: ["skills/s"], settings: "s.json", schema: "schema.json" },
      main: `throw new Error("nope");`,
      files: {
        "skills/s/SKILL.md": "x",
        "s.json": JSON.stringify([{ key: "k", type: "boolean", default: true, explain: "e" }]),
        "schema.json": "{}",
      },
    });
    const host = await loadPlugins(opts({ enabled: ["boom"] }));
    assert.equal(host.get("boom")?.state, "error");
    assert.deepEqual(host.skills(), []);
    assert.deepEqual(host.settingDefs(), []);
    assert.deepEqual(host.validators(), []);
  });
});

describe("plugin settings in the context", () => {
  test("a bad plugin value in a settings file is reported with the key and how to unset it", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { good: { level: "high" } } }));
    assert.throws(
      () => host.context().setting("plugins.good.level"),
      (err: unknown) =>
        err instanceof AiveError && err.code === "SETTINGS_FILE_INVALID" && err.hint.includes("plugins.good.level") && err.hint.includes("aive settings unset plugins.good.level"),
    );
  });
});

describe("plugin context and import hooks", () => {
  test("every context carries the SDK; the signal is passed through when given", async () => {
    const host = await loadPlugins(opts({ enabled: [] }));
    const plain = host.context();
    assert.equal(plain.signal, undefined);
    assert.equal(plain.aive.version, CORE_VERSION);
    const stop = new AbortController();
    assert.equal(host.context({ signal: stop.signal }).signal, stop.signal);
    assert.equal(host.context().aive, plain.aive, "one SDK per host");
  });

  test("log and progress callbacks reach plugins through ctx.aive", async () => {
    const lines: string[] = [];
    const host = await loadPlugins(opts({ enabled: [], log: (l: string) => lines.push(l), progress: (l: string, f: number) => lines.push(`${l}:${f}`) }));
    host.context().aive.log("hello");
    host.context().aive.progress("work", 2);
    assert.deepEqual(lines, ["hello", "work:1"]);
  });

  test("ctx.validate validates with the enabled plugins' checks", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    const doc = { aive: "1.0", output: { width: 1280, height: 720, fps: 30 }, media: {}, tracks: [] };
    const result = await host.context().aive.project.validate(doc);
    assert.ok(result.warnings.some((w) => w.source === "good"));
    assert.ok((await host.context().validate!(doc)).warnings.some((w) => w.source === "good"));
  });

  test("ctx.setting reads the settings files once per context, a new context sees changes", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    const file = path.join(env.home, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ plugins: { good: { level: 5 } } }));
    const ctx = host.context();
    assert.equal(ctx.setting("plugins.good.level"), 5);
    fs.writeFileSync(file, JSON.stringify({ plugins: { good: { level: 8 } } }));
    assert.equal(ctx.setting("plugins.good.level"), 5, "same context: remembered");
    assert.equal(host.context().setting("plugins.good.level"), 8, "new context: fresh read");
  });

  test("a failed settings read is not remembered", async () => {
    makeGood(env.builtinDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    const file = path.join(env.home, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ plugins: { good: { level: "high" } } }));
    const ctx = host.context();
    assert.throws(() => ctx.setting("plugins.good.level"), AiveError);
    fs.writeFileSync(file, JSON.stringify({ plugins: { good: { level: 2 } } }));
    assert.equal(ctx.setting("plugins.good.level"), 2);
  });

  test("the SDK is frozen, and so are its groups", async () => {
    const aive = (await loadPlugins(opts({ enabled: [] }))).context().aive;
    assert.ok(Object.isFrozen(aive));
    for (const group of [aive.paths, aive.project, aive.timeline, aive.edit, aive.media, aive.ffmpeg, aive.frames, aive.analysis, aive.fs, aive.process, aive.suggest]) assert.ok(Object.isFrozen(group));
    assert.throws(() => { (aive as unknown as Record<string, unknown>)["version"] = "9"; }, TypeError);
  });

  test("a plugin setting with an invalid pattern makes the plugin an error, with the reason", async () => {
    makePlugin(env.builtinDir, "badpat", { manifest: { settings: "settings.json" }, files: { "settings.json": JSON.stringify([{ key: "x", type: "string", default: "a", pattern: "(", explain: "x" }]) } });
    makePlugin(env.builtinDir, "okpat", { manifest: { settings: "settings.json" }, files: { "settings.json": JSON.stringify([{ key: "x", type: "string", default: "ab", pattern: "[a-z]+", explain: "x" }]) } });
    const host = await loadPlugins(opts({ enabled: ["badpat", "okpat"] }));
    assert.equal(host.get("badpat")!.state, "error");
    assert.match(host.get("badpat")!.reason!, /plugins\.badpat\.x.*regular expression/);
    assert.equal(host.get("okpat")!.state, "enabled");
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { okpat: { x: "ab1" } } }));
    assert.throws(() => host.context().setting("plugins.okpat.x"), (e: unknown) => e instanceof AiveError && e.code === "SETTINGS_FILE_INVALID", "pattern is anchored: ab1 does not match [a-z]+");
  });

  test("importHooks lists the enabled plugins' import hooks and runs them with the context", async () => {
    makePlugin(env.builtinDir, "indexer", {
      manifest: { hooks: ["import"] },
      main: `export default { import: async (media, ctx) => { ctx.aive.log("indexing " + media.id + " " + media.file + " " + media.reused + " " + (ctx.signal ? "signal" : "no-signal")); } };`,
    });
    makePlugin(env.builtinDir, "quiet", { main: `export default {};` });
    makePlugin(env.builtinDir, "off", { manifest: { hooks: ["import"] }, main: `export default { import: async () => { throw new Error("must not run"); } };` });
    const lines: string[] = [];
    const host = await loadPlugins(opts({ enabled: ["indexer", "quiet"], log: (l: string) => lines.push(l) }));
    const hooks = host.importHooks();
    assert.deepEqual(hooks.map((h) => h.plugin), ["indexer"]);
    assert.equal(host.get("indexer")!.state, "enabled");
    assert.deepEqual(host.get("indexer")!.hooks, ["import"]);
    await hooks[0]!.run({ id: "m1", file: "/x/a.mp4", reused: true, projectDir: "/x", ref: { path: "a.mp4" } }, host.context({ signal: new AbortController().signal }));
    assert.deepEqual(lines, ["indexing m1 /x/a.mp4 true signal"]);
  });
});

describe("disabled plugins", () => {
  test("module is never imported and nothing is registered", async () => {
    const marker = path.join(env.root, "marker-disabled");
    makePlugin(env.builtinDir, "sleepy", {
      manifest: { hooks: ["cli"], skills: ["skills/s"], settings: "s.json", schema: "schema.json" },
      main: `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "loaded");
export default { cli: [{ name: "zzz", summary: "s", usage: "u", run: async () => ({ data: 0, text: "" }) }] };`,
      files: {
        "skills/s/SKILL.md": "x",
        "s.json": JSON.stringify([{ key: "k", type: "boolean", default: true, explain: "e" }]),
        "schema.json": "{}",
      },
    });
    const host = await loadPlugins(opts({ enabled: [] }));
    assert.equal(host.get("sleepy")?.state, "disabled");
    assert.deepEqual(host.get("sleepy")?.hooks, ["cli"]);
    assert.equal(fs.existsSync(marker), false, "module must not be imported");
    assert.deepEqual(host.commands(), []);
    assert.deepEqual(host.validators(), []);
    assert.deepEqual(host.settingDefs(), []);
    assert.deepEqual(host.skills(), []);

    const again = await loadPlugins(opts({ enabled: ["sleepy"] }));
    assert.equal(again.get("sleepy")?.state, "enabled");
    assert.equal(fs.readFileSync(marker, "utf8"), "loaded", "the same module does get imported once enabled");
  });
});

describe("name and command clashes", () => {
  test("a user plugin with a built-in's name is an error; the built-in is unaffected", async () => {
    makeGood(env.builtinDir);
    makeGood(env.userDir);
    const host = await loadPlugins(opts({ enabled: ["good"] }));
    const builtin = host.plugins.find((p) => p.source === "builtin")!;
    const user = host.plugins.find((p) => p.source === "user")!;
    assert.equal(builtin.state, "enabled");
    assert.equal(user.state, "error");
    assert.match(user.reason!, /a built-in plugin with this name exists/);
    assert.equal(host.get("good")?.source, "builtin", "get() returns the built-in");
    assert.equal(host.commands().length, 1);
  });

  test("a command named like a reserved core command is an error", async () => {
    assert.ok(RESERVED_COMMANDS.includes("render"));
    assert.ok(RESERVED_COMMANDS.includes("uninstall"));
    makePlugin(env.builtinDir, "hijack", {
      manifest: { hooks: ["cli"] },
      main: `export default { cli: [{ name: "render", summary: "s", usage: "u", run: async () => ({ data: 0, text: "" }) }] };`,
    });
    const host = await loadPlugins(opts({ enabled: ["hijack"] }));
    assert.equal(host.get("hijack")?.state, "error");
    assert.match(host.get("hijack")!.reason!, /render.*reserved|reserved.*render/i);
    assert.deepEqual(host.commands(), []);
  });

  test("vision and library are not reserved (plugins own them); reservedCommands can be overridden", async () => {
    assert.ok(!RESERVED_COMMANDS.includes("vision"));
    assert.ok(!RESERVED_COMMANDS.includes("library"));
    makePlugin(env.builtinDir, "viz", {
      manifest: { hooks: ["cli"] },
      main: `export default { cli: [{ name: "vision", summary: "s", usage: "u", run: async () => ({ data: 0, text: "" }) }] };`,
    });
    assert.equal((await loadPlugins(opts({ enabled: ["viz"] }))).get("viz")?.state, "enabled");
    const strict = await loadPlugins(opts({ enabled: ["viz"], reservedCommands: ["vision"] }));
    assert.equal(strict.get("viz")?.state, "error");
    assert.match(strict.get("viz")!.reason!, /vision.*reserved/);
  });

  test("two plugins with the same command: the later one is an error", async () => {
    const cmd = `export default { cli: [{ name: "dup", summary: "s", usage: "u", run: async () => ({ data: 0, text: "" }) }] };`;
    makePlugin(env.builtinDir, "aaa", { manifest: { hooks: ["cli"] }, main: cmd });
    makePlugin(env.builtinDir, "bbb", { manifest: { hooks: ["cli"] }, main: cmd });
    const host = await loadPlugins(opts({ enabled: ["aaa", "bbb"] }));
    assert.equal(host.get("aaa")?.state, "enabled");
    assert.equal(host.get("bbb")?.state, "error");
    assert.match(host.get("bbb")!.reason!, /dup.*aaa/);
    assert.equal(host.commands().length, 1);
  });

  test("a plugin named `enabled` would collide with the plugins.enabled setting and is rejected", async () => {
    makePlugin(env.builtinDir, "enabled");
    const host = await loadPlugins(opts({ enabled: [] }));
    assert.equal(host.get("enabled")?.state, "error");
  });
});

describe("discoverPlugins", () => {
  test("reads manifests without loading code, builtin first then user", async () => {
    const marker = path.join(env.root, "marker-discover");
    makePlugin(env.builtinDir, "b1", { main: `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "x"); export default {};` });
    makePlugin(env.userDir, "u1");
    makePlugin(env.userDir, "u0", { manifest: { core: "^9.0.0" } });
    const found = await discoverPlugins({ builtinDir: env.builtinDir, userDir: env.userDir });
    assert.deepEqual(found.map((d) => `${d.source}:${d.name}`), ["builtin:b1", "user:u0", "user:u1"]);
    assert.equal(found[0]!.manifest?.version, "1.2.3");
    assert.equal(found[0]!.error, undefined);
    assert.equal(fs.existsSync(marker), false);
  });
});

describe("enablePlugin / disablePlugin", () => {
  test("enable writes plugins.enabled in the global settings, deduped, order kept", async () => {
    makePlugin(env.builtinDir, "alpha");
    makePlugin(env.builtinDir, "beta");
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["alpha"] } }));
    await enablePlugin("beta", { scope: "global", ...opts() });
    await enablePlugin("beta", { scope: "global", ...opts() });
    await enablePlugin("alpha", { scope: "global", ...opts() });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.home, "settings.json"), "utf8")).plugins.enabled, ["alpha", "beta"]);

    await disablePlugin("alpha", { scope: "global", ...opts() });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.home, "settings.json"), "utf8")).plugins.enabled, ["beta"]);
    assert.deepEqual(loadSettings().get("plugins.enabled"), ["beta"]);
  });

  test("project scope writes the project settings and starts from the effective list", async () => {
    makePlugin(env.builtinDir, "alpha");
    makePlugin(env.builtinDir, "beta");
    const projectDir = path.join(env.root, "proj");
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["alpha"] } }));
    await enablePlugin("beta", { scope: "project", projectDir, ...opts() });
    const projectFile = path.join(projectDir, ".aive", "settings.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(projectFile, "utf8")).plugins.enabled, ["alpha", "beta"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(env.home, "settings.json"), "utf8")).plugins.enabled, ["alpha"]);

    const host = await loadPlugins(opts({ projectDir }));
    assert.equal(host.get("beta")?.state, "enabled");
    await disablePlugin("alpha", { scope: "project", projectDir, ...opts() });
    assert.equal((await loadPlugins(opts({ projectDir }))).get("alpha")?.state, "disabled");
  });

  test("unknown plugin: PLUGIN_UNKNOWN with a did-you-mean", async () => {
    makeGood(env.builtinDir, "captions");
    for (const fn of [enablePlugin, disablePlugin]) {
      await assert.rejects(
        fn("captoins", { scope: "global", ...opts() }),
        (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_UNKNOWN" && /Did you mean `captions`/.test(err.message + err.hint),
      );
    }
  });

  test("enabling an incompatible plugin: PLUGIN_INCOMPATIBLE with the reason", async () => {
    makePlugin(env.builtinDir, "future", { manifest: { core: "^2.0.0" } });
    await assert.rejects(
      enablePlugin("future", { scope: "global", ...opts() }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_INCOMPATIBLE" && err.message.includes("needs core ^2.0.0, this aive has core 1.0.0"),
    );
    assert.equal(fs.existsSync(path.join(env.home, "settings.json")), false);
  });

  test("enabling a plugin with an invalid manifest: PLUGIN_INVALID with the reason", async () => {
    makePlugin(env.builtinDir, "broken", { manifest: { version: "nope" } });
    await assert.rejects(
      enablePlugin("broken", { scope: "global", ...opts() }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_INVALID" && /version/.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(env.home, "settings.json")), false);
  });

  test("a name listed as enabled but no longer installed can still be disabled", async () => {
    fs.writeFileSync(path.join(env.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["gone", "good"] } }));
    makeGood(env.builtinDir);
    await disablePlugin("gone", { scope: "global", ...opts() });
    assert.deepEqual(loadSettings().get("plugins.enabled"), ["good"]);
  });
});

describe("addPlugin", () => {
  test("copies a local plugin folder into the user dir; it is disabled until enabled", async () => {
    const src = makeGood(path.join(env.root, "src"), "good");
    fs.mkdirSync(path.join(src, ".git"));
    fs.writeFileSync(path.join(src, ".git", "HEAD"), "ref");
    const status = await addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir });
    assert.equal(status.name, "good");
    assert.equal(status.source, "user");
    assert.equal(status.state, "disabled");
    assert.equal(status.dir, path.join(env.userDir, "good"));
    assert.ok(fs.existsSync(path.join(env.userDir, "good", "skills", "good", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(env.userDir, "good", "index.ts")));
    assert.equal(fs.existsSync(path.join(env.userDir, "good", ".git")), false);
    assert.deepEqual(fs.readdirSync(env.userDir), ["good"], "no temp leftovers");
  });

  test("creates the user dir when missing", async () => {
    const src = makeGood(path.join(env.root, "src"));
    const userDir = path.join(env.root, "fresh", "plugins");
    await addPlugin(src, { userDir, builtinDir: env.builtinDir });
    assert.ok(fs.existsSync(path.join(userDir, "good", "aive-plugin.json")));
  });

  test("the source folder name may differ from the plugin name", async () => {
    const src = makeGood(path.join(env.root, "src"), "good");
    const renamed = path.join(env.root, "src", "good-checkout");
    fs.renameSync(src, renamed);
    const status = await addPlugin(renamed, { userDir: env.userDir, builtinDir: env.builtinDir });
    assert.equal(status.dir, path.join(env.userDir, "good"));
  });

  test("refuses to overwrite an existing user plugin: PLUGIN_EXISTS", async () => {
    const src = makeGood(path.join(env.root, "src"));
    await addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir });
    await assert.rejects(
      addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_EXISTS",
    );
  });

  test("refuses to shadow a built-in: PLUGIN_EXISTS", async () => {
    makeGood(env.builtinDir);
    const src = makeGood(path.join(env.root, "src"));
    await assert.rejects(
      addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_EXISTS" && /built-in/.test(err.message),
    );
    assert.deepEqual(fs.readdirSync(env.userDir), []);
  });

  test("validates the manifest before copying: PLUGIN_INVALID with the problems", async () => {
    const src = makePlugin(path.join(env.root, "src"), "broken", { manifest: { version: "x", hooks: ["nope"] } });
    await assert.rejects(
      addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_INVALID" && /version/.test(err.message) && /nope/.test(err.message),
    );
    assert.deepEqual(fs.readdirSync(env.userDir), []);
    await assert.rejects(
      addPlugin(path.join(env.root, "does-not-exist"), { userDir: env.userDir, builtinDir: env.builtinDir }),
      (err: unknown) => err instanceof AiveError && err.code === "PLUGIN_INVALID",
    );
  });

  test("an added plugin can then be enabled and loaded", async () => {
    const src = makeGood(path.join(env.root, "src"));
    await addPlugin(src, { userDir: env.userDir, builtinDir: env.builtinDir });
    await enablePlugin("good", { scope: "global", ...opts() });
    const host = await loadPlugins(opts());
    assert.equal(host.get("good")?.state, "enabled");
    assert.deepEqual(host.commands().map((c) => c.name), ["greet"]);
  });
});
