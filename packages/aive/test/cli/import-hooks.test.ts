/** `aive import` runs enabled plugins' `import` hooks after the entry is saved; failures warn, `--no-hooks` skips. */
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { after, before, test } from "node:test";
import type { Project } from "../../src/core/types.ts";
import { makeTestVideo } from "../helpers/media.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

let sb: Sandbox;
before(async () => {
  sb = await makeSandbox();
  // Two user plugins with an import hook: "marker" records what it was given, "grumpy" always fails.
  const plugins = join(sb.home, "plugins");
  for (const name of ["marker", "grumpy", "aaa-deleter"]) {
    await mkdir(join(plugins, name), { recursive: true });
    await writeFile(join(plugins, name, "aive-plugin.json"), JSON.stringify({ name, version: "1.0.0", core: "^1.0.0", description: `The ${name} plugin`, hooks: ["import"] }));
  }
  await writeFile(join(plugins, "marker", "index.ts"), `
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
export default {
  import: async (media, ctx) => {
    const dir = await ctx.aive.paths.pluginDir(ctx.projectDir, "marker");
    await writeFile(join(dir, media.id + ".json"), JSON.stringify({ ...media, signal: ctx.signal instanceof AbortSignal }));
  },
};
`);
  // Deletes the file named in AIVE_TEST_VICTIM (when set) the first time it runs: later media then cannot be found.
  await writeFile(join(plugins, "aaa-deleter", "index.ts"), `
import { rm } from "node:fs/promises";
export default { import: async () => { if (process.env.AIVE_TEST_VICTIM) await rm(process.env.AIVE_TEST_VICTIM, { force: true }); } };
`);
  await writeFile(join(plugins, "grumpy", "index.ts"), `export default { import: async () => { throw new Error("no thanks"); } };\n`);
  await writeFile(join(sb.home, "settings.json"), JSON.stringify({ plugins: { enabled: ["marker", "grumpy", "aaa-deleter"] } }));
});
after(() => removeSandbox(sb));

test("import hooks run per media with the decode path; a failing hook warns and does not fail the import", async () => {
  const video = await makeTestVideo({ seconds: 1 });
  const dir = join(sb.work, "hooks");
  assert.equal((await runCli(sb, ["new", "hooks"])).code, 0);
  const r = await runCli(sb, ["import", video, "--no-proxy", "--json"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /warning: grumpy could not process m1: no thanks/);
  const data = jsonData(r) as { hooks: { plugin: string; media: string; ok: boolean; error?: string }[]; imported: unknown[] };
  assert.equal(data.imported.length, 1);
  assert.deepEqual(data.hooks, [
    { plugin: "aaa-deleter", media: "m1", ok: true },
    { plugin: "grumpy", media: "m1", ok: false, error: "no thanks" }, // plugins run in folder-name order
    { plugin: "marker", media: "m1", ok: true },
  ]);
  const project = JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project;
  assert.ok(project.media["m1"], "the import stays saved");
  const seen = JSON.parse(await readFile(join(dir, ".aive", "plugins", "marker", "m1.json"), "utf8")) as { id: string; file: string; reused: boolean; signal: boolean; projectDir: string; ref: { path: string; info: { duration: number } }; proxy?: string };
  assert.deepEqual({ id: seen.id, reused: seen.reused, signal: seen.signal }, { id: "m1", reused: false, signal: true });
  assert.equal(seen.projectDir, dir);
  assert.deepEqual(seen.ref, project.media["m1"], "the saved media entry");
  assert.equal(seen.proxy, undefined, "no proxy with --no-proxy");
  assert.ok(seen.file.startsWith("/") || /^[A-Za-z]:/.test(seen.file), seen.file);
  assert.match(seen.file, /\.(mp4|mov|mkv)$/);

  // Importing the same file again: the hook runs again and knows it is a re-import.
  const again = await runCli(sb, ["import", video, "--json"], dir);
  assert.equal(again.code, 0, again.stderr);
  const second = JSON.parse(await readFile(join(dir, ".aive", "plugins", "marker", "m1.json"), "utf8")) as { reused: boolean; proxy?: string };
  assert.equal(second.reused, true);
  assert.ok(second.proxy !== undefined && isAbsolute(second.proxy) && second.proxy.includes("proxies"), `absolute proxy path, got ${second.proxy}`);
});

test("--no-hooks skips every import hook", async () => {
  const video = await makeTestVideo({ seconds: 1, width: 160, height: 120 });
  const dir = join(sb.work, "nohooks");
  assert.equal((await runCli(sb, ["new", "nohooks"])).code, 0);
  const r = await runCli(sb, ["import", video, "--no-proxy", "--no-hooks", "--json"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /grumpy/);
  assert.deepEqual((jsonData(r) as { hooks: unknown[] }).hooks, []);
  await assert.rejects(readdir(join(dir, ".aive", "plugins", "marker")), { code: "ENOENT" });
});

test("a failing file later in the list does not stop the plugins on the media already saved; the rest is named", async () => {
  const good = await makeTestVideo({ seconds: 1, width: 200, height: 100 });
  const bad = join(sb.work, "broken.mp4");
  await writeFile(bad, "this is not a video");
  const dir = join(sb.work, "partial");
  assert.equal((await runCli(sb, ["new", "partial"])).code, 0);
  const r = await runCli(sb, ["import", good, bad, "--no-proxy", "--json"], dir);
  assert.notEqual(r.code, 0);
  assert.equal((JSON.parse(r.stdout) as { ok: boolean }).ok, false);
  assert.match(r.stderr, /Not finished: broken\.mp4\. Run `aive import .*broken\.mp4.*` again/);
  const seen = JSON.parse(await readFile(join(dir, ".aive", "plugins", "marker", "m1.json"), "utf8")) as { id: string };
  assert.equal(seen.id, "m1", "the hook ran for the media that was saved");
  const project = JSON.parse(await readFile(join(dir, "project.aive.json"), "utf8")) as Project;
  assert.deepEqual(Object.keys(project.media), ["m1"]);
});

test("a media whose file is gone when the hooks start is a failed outcome, not a failed command", async () => {
  const a = await makeTestVideo({ seconds: 1, width: 210, height: 100 });
  const b = await makeTestVideo({ seconds: 1, width: 220, height: 100 });
  const dir = join(sb.work, "vanish");
  assert.equal((await runCli(sb, ["new", "vanish"])).code, 0);
  process.env["AIVE_TEST_VICTIM"] = b;
  try {
    const r = await runCli(sb, ["import", a, b, "--no-proxy", "--json"], dir);
    assert.equal(r.code, 0, r.stderr);
    const hooks = (jsonData(r) as { hooks: { plugin: string; media: string; ok: boolean; error?: string }[] }).hooks;
    const m2 = hooks.filter((h) => h.media === "m2");
    assert.equal(m2.length, 3);
    assert.ok(m2.every((h) => !h.ok && /not found/i.test(h.error ?? "")), JSON.stringify(m2));
    assert.ok(hooks.filter((h) => h.media === "m1").every((h) => h.plugin === "grumpy" ? !h.ok : h.ok));
  } finally {
    delete process.env["AIVE_TEST_VICTIM"];
  }
});
