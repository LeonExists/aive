import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

describe("cli basics", () => {
  let sb: Sandbox;
  before(async () => {
    sb = await makeSandbox();
  });
  after(() => removeSandbox(sb));

  it("--version prints the package and plugin API versions", async () => {
    const r = await runCli(sb, ["--version"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^aive 0\.1\.0 \(plugin API 1\.0\.0\)\n$/);
    const j = jsonData(await runCli(sb, ["--version", "--json"])) as { version: string; core: string };
    assert.deepEqual(j, { version: "0.1.0", core: "1.0.0" });
  });

  it("help lists core, plugin and later-phase commands", async () => {
    const r = await runCli(sb, ["help"]);
    assert.equal(r.code, 0);
    for (const name of ["new", "import", "validate", "frames", "doctor", "cut", "vision", "uninstall"]) assert.match(r.stdout, new RegExp(`^\\s+${name}\\s`, "m"));
    assert.equal((await runCli(sb, [])).stdout, r.stdout, "no arguments shows help");
    const one = await runCli(sb, ["help", "frames"]);
    assert.match(one.stdout, /aive frames <t1,t2/);
    const viaFlag = await runCli(sb, ["frames", "--help"]);
    assert.equal(viaFlag.stdout, one.stdout);
  });

  it("an unknown command suggests the closest one and exits 1", async () => {
    const r = await runCli(sb, ["valdate"]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^error: Unknown command "valdate"\. Did you mean `validate`\?\nhint: .+\n$/);
  });

  it("--json errors are one JSON document on stdout with no stderr noise", async () => {
    const r = await runCli(sb, ["valdate", "--json"]);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "");
    const doc = JSON.parse(r.stdout) as { ok: boolean; error: { code: string; message: string; hint: string; details: { didYouMean: string } } };
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, "UNKNOWN_COMMAND");
    assert.equal(doc.error.details.didYouMean, "validate");
    assert.ok(doc.error.hint.length > 0);
  });

  it("commands that need a project fail with PROJECT_NOT_FOUND outside one", async () => {
    const r = await runCli(sb, ["history", "--json"]);
    assert.equal(r.code, 1);
    assert.equal((JSON.parse(r.stdout) as { error: { code: string } }).error.code, "PROJECT_NOT_FOUND");
  });

  it("usage errors name the command's usage", async () => {
    const r = await runCli(sb, ["new"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /error: A required argument is missing\./);
    assert.match(r.stderr, /aive new <name>/);
    const bad = await runCli(sb, ["new", "x", "--bogus"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Unknown option '--bogus'/);
  });

  it("later-phase commands say when they arrive", async () => {
    // `vision` is a plugin command now (vision-transcript, Phase 2); the placeholder only shows when that plugin is off.
    for (const [cmd, phase] of [["style", 3], ["library", 3], ["archive", 5], ["restore", 5], ["uninstall", 5]] as const) {
      const r = await runCli(sb, [cmd, "--json"]);
      assert.equal(r.code, 1);
      const e = (JSON.parse(r.stdout) as { error: { code: string; message: string } }).error;
      assert.equal(e.code, "NOT_AVAILABLE");
      assert.match(e.message, new RegExp(`until Phase ${phase}`));
    }
  });

  it("settings: list, set, get, unset, explain, and a broken settings file can still be repaired", async () => {
    assert.deepEqual(jsonData(await runCli(sb, ["settings", "get", "render.codec", "--json"])), { key: "render.codec", value: "h264", source: "default" });
    const set = await runCli(sb, ["settings", "set", "render.codec", "h265"]);
    assert.equal(set.code, 0);
    assert.match(set.stdout, /render\.codec = h265 \(global\)/);
    assert.deepEqual(jsonData(await runCli(sb, ["settings", "get", "render.codec", "--json"])), { key: "render.codec", value: "h265", source: "global" });
    assert.match((await runCli(sb, ["settings", "list"])).stdout, /render\.codec\s+h265\s+\(global\)/);
    const listed = (jsonData(await runCli(sb, ["settings", "list", "--json"])) as { settings: Record<string, unknown>[] }).settings;
    const enc = listed.find((x) => x["key"] === "render.encoder")!;
    assert.equal(typeof enc["explain"], "string");
    assert.deepEqual([enc["type"], enc["allowed"]], ["string", ["auto", "nvenc", "videotoolbox", "qsv", "cpu"]]);
    assert.equal(listed.find((x) => x["key"] === "preview.proxyHeight")!["min"], 144);
    const explain = await runCli(sb, ["settings", "explain", "render.encoder"]);
    assert.match(explain.stdout, /^render\.encoder: .+\n\s+current: auto \(default\)/);
    assert.match(explain.stdout, /one of: auto, nvenc, videotoolbox, qsv, cpu/);
    await runCli(sb, ["settings", "unset", "render.codec"]);
    assert.equal((jsonData(await runCli(sb, ["settings", "get", "render.codec", "--json"])) as { source: string }).source, "default");

    const bad = await runCli(sb, ["settings", "set", "render.codec", "mpeg"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /not allowed/);
    const unknown = await runCli(sb, ["settings", "get", "render.codek"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /render\.codec/);

    // Corrupt the global settings file: reads fail, but set/unset repair it.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${sb.home}/settings.json`, '{"render": {"codec": "bogus"}}');
    assert.equal((await runCli(sb, ["settings", "get", "render.codec"])).code, 1);
    assert.equal((await runCli(sb, ["settings", "unset", "render.codec"])).code, 0);
    assert.equal((await runCli(sb, ["settings", "get", "render.codec"])).stdout.trim(), "h264");
  });

  it("plugins: list shows cut enabled; disable and enable round-trip", async () => {
    const list = jsonData(await runCli(sb, ["plugins", "list", "--json"])) as { plugins: { name: string; state: string; skills: string[] }[] };
    assert.equal(list.plugins.find((p) => p.name === "cut")?.state, "enabled");
    const skills = list.plugins.find((p) => p.name === "cut")!.skills;
    assert.equal(skills.length, 1);
    assert.ok(path.isAbsolute(skills[0]!) && skills[0]!.endsWith(path.join("skills", "cut")), skills[0]);
    assert.match((await runCli(sb, ["plugins", "list"])).stdout, /^cut\s+\S+\s+enabled\s+built-in/m);
    assert.equal((await runCli(sb, ["plugins", "disable", "cut"])).code, 0);
    const off = await runCli(sb, ["cut", "help", "--json"]);
    assert.equal(off.code, 1, "a disabled plugin registers no command");
    assert.equal((JSON.parse(off.stdout) as { error: { hint: string } }).error.hint, "Plugin cut provides this command but is disabled: `aive plugins enable cut`");
    assert.match((await runCli(sb, ["plugins", "list"])).stdout, /^cut\s+\S+\s+disabled/m);
    assert.equal((await runCli(sb, ["plugins", "enable", "cut"])).code, 0);
    assert.equal((await runCli(sb, ["cut", "help"])).code, 0);
    const missing = await runCli(sb, ["plugins", "enable", "cutt"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Did you mean `cut`/);
  });

  it("new creates a project and prints next steps; --dir and --width/--fps work", async () => {
    const r = await runCli(sb, ["new", "demo", "--fps", "24", "--width", "1280", "--height", "720"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Next steps:\n\s+cd demo/);
    const { readFile } = await import("node:fs/promises");
    const project = JSON.parse(await readFile(`${sb.work}/demo/project.aive.json`, "utf8")) as { output: { width: number; fps: number } };
    assert.deepEqual([project.output.width, project.output.fps], [1280, 24]);
    const again = await runCli(sb, ["new", "demo"]);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
    const nested = jsonData(await runCli(sb, ["new", "other", "--dir", "sub/dir", "--json"])) as { dir: string };
    assert.match(nested.dir, /sub[\\/]dir[\\/]other$/);
    // --project-dir lets commands run from anywhere
    assert.equal((await runCli(sb, ["history", "--project-dir", "demo"])).code, 0);
    assert.equal((await runCli(sb, ["history", "--project-dir=demo"])).code, 0);
    assert.equal((await runCli(sb, ["--project-dir", "demo", "history"])).code, 0);
    assert.match((await runCli(sb, ["help"])).stdout, /--project-dir <dir>/);
    const old = await runCli(sb, ["history", "--project", "demo"]);
    assert.equal(old.code, 1, "--project is not a global flag");
    assert.match(old.stderr, /Unknown option '--project'/);
  });

  it("save needs a message and reports unchanged files", async () => {
    await runCli(sb, ["new", "savetest"]);
    const cwd = `${sb.work}/savetest`;
    assert.equal((await runCli(sb, ["save"], cwd)).code, 1);
    const same = await runCli(sb, ["save", "-m", "again"], cwd);
    assert.equal(same.code, 0);
    assert.match(same.stdout, /No change: .* v1\./);
  });

  it("validate exits 2 on errors and lists them in both modes", async () => {
    await runCli(sb, ["new", "badproj"]);
    const cwd = `${sb.work}/badproj`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${cwd}/project.aive.json`, JSON.stringify({ aive: "1.0", output: { width: 1920, height: 1080, fps: 30 }, media: {}, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "nope", in: 0, out: 1 }] }] }));
    const human = await runCli(sb, ["validate"], cwd);
    assert.equal(human.code, 2);
    assert.match(human.stderr, /error: The project has 1 error\./);
    assert.match(human.stderr, /problem: .+\n\s+fix: /);
    const json = await runCli(sb, ["validate", "--json"], cwd);
    assert.equal(json.code, 2);
    const doc = JSON.parse(json.stdout) as { ok: boolean; error: { code: string; details: { errors: unknown[] } } };
    assert.equal(doc.error.code, "VALIDATION_FAILED");
    assert.equal(doc.error.details.errors.length, 1);
    assert.equal((await runCli(sb, ["history", "--json"], cwd)).stdout.includes("Manual edit"), false, "an invalid file is not saved as a version");
  });

  it("validate says when -m and --why were not recorded", async () => {
    await runCli(sb, ["new", "nochange"]);
    const r = await runCli(sb, ["validate", "-m", "x", "--why", "y"], `${sb.work}/nochange`);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /No change; message not recorded\./);
  });

  it("import refuses an invalid project and does not save it as a version", async () => {
    await runCli(sb, ["new", "badimport"]);
    const cwd = `${sb.work}/badimport`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${cwd}/project.aive.json`, JSON.stringify({ aive: "1.0", output: { width: 1920, height: 1080, fps: 30 }, media: {}, tracks: [{ id: "v1", kind: "video", clips: [{ id: "c1", media: "nope", in: 0, out: 1 }] }] }));
    const r = await runCli(sb, ["import", "whatever.mp4"], cwd);
    assert.equal(r.code, 2);
    const versions = jsonData(await runCli(sb, ["history", "--json"], cwd)) as { versions: unknown[] };
    assert.equal(versions.versions.length, 1);
  });

  it("a malformed settings file is reported as a settings error, once", async () => {
    await runCli(sb, ["new", "badsettings"]);
    const cwd = `${sb.work}/badsettings`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${cwd}/.aive/settings.json`, '{"plugins": {"cut": {"minClipFrames": "many"}}}');
    for (const cmd of [["validate"], ["frames", "0"], ["render"], ["doctor"]]) {
      const r = await runCli(sb, [...cmd, "--json"], cwd);
      assert.equal(r.code, 1, cmd.join(" "));
      const body = JSON.parse(r.stdout) as { error: { code: string; message: string } };
      if (cmd[0] === "doctor") assert.match(body.error.message, /✗ project: .*settings\.json/, "doctor names the settings file");
      else assert.match(body.error.code, /SETTING/, cmd.join(" "));
      assert.doesNotMatch(r.stdout, /validate hook/);
    }
    // A bad core value makes the plugin list unreadable: the fallback warns once for commands that never read settings,
    // and commands that do read settings report the error only.
    await writeFile(`${cwd}/.aive/settings.json`, '{"render": {"codec": "bogus"}}');
    const h = await runCli(sb, ["history"], cwd);
    assert.equal(h.code, 0);
    assert.equal(h.stderr.split("warning:").length - 1, 1, "history never reads settings, so the warning appears once");
    const v = await runCli(sb, ["validate"], cwd);
    assert.equal(v.code, 1);
    assert.doesNotMatch(v.stderr, /warning:/);
    assert.equal(v.stderr.split("error:").length - 1, 1);
  });

  it("invalid JSON in the project file is a user error", async () => {
    await runCli(sb, ["new", "brokenjson"]);
    const cwd = `${sb.work}/brokenjson`;
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${cwd}/project.aive.json`, "{ nope");
    const r = await runCli(sb, ["validate"], cwd);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /line 1/);
  });
});
