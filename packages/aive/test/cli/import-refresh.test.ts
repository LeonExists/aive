/** `aive import` of a file already in the project writes the project when its entry was refreshed. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Project } from "../../src/core/types.ts";
import { makeCodedVideo } from "../helpers/frame-media.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

let sb: Sandbox;
before(async () => {
  sb = await makeSandbox();
});
after(() => removeSandbox(sb));

test("re-importing a legacy (pre-cleanliness-check) entry persists the normalised reference", async () => {
  const ts = await makeCodedVideo({ fps: "25", frames: 50, container: "ts" });
  const dir = join(sb.work, "legacy");
  assert.equal((await runCli(sb, ["new", "legacy", "--fps", "25"])).code, 0);
  const first = await runCli(sb, ["import", ts, "--no-proxy", "--json"], dir);
  assert.equal(first.code, 0, first.stderr);
  const file = join(dir, "project.aive.json");
  const project = JSON.parse(await readFile(file, "utf8")) as Project;
  const ref = project.media["m1"]!;
  assert.equal(ref.normalized, ".aive/normalized/m1.mp4");
  // what an import from before the checks wrote
  delete ref.normalized;
  for (const k of ["startTime", "videoStream", "colorMatrix", "pixFmt", "hasAlpha"] as const) delete ref.info![k];
  await writeFile(file, JSON.stringify(project, null, 2));

  const again = await runCli(sb, ["import", ts, "--no-proxy", "--json"], dir);
  assert.equal(again.code, 0, again.stderr);
  const data = jsonData(again) as { imported: Array<{ reused: boolean; normalized: string | null }>; version: number | null };
  assert.equal(data.imported[0]!.reused, true);
  assert.equal(data.imported[0]!.normalized, ".aive/normalized/m1.mp4");
  assert.notEqual(data.version, null, "saved as a version");
  const saved = JSON.parse(await readFile(file, "utf8")) as Project;
  assert.equal(saved.media["m1"]!.normalized, ".aive/normalized/m1.mp4");
  assert.equal(saved.media["m1"]!.info?.videoStream, 0);
});
