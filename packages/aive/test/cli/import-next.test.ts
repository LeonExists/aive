/** `aive import` says what to do when the timeline is still empty afterwards (text and JSON `next`). */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { makeTestVideo } from "../helpers/media.ts";
import { jsonData, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

let sb: Sandbox;
before(async () => {
  sb = await makeSandbox();
});
after(() => removeSandbox(sb));

test("import into an empty timeline points at `aive cut rough`; once something is placed there is no hint", async () => {
  const video = await makeTestVideo({ seconds: 2 });
  const dir = join(sb.work, "nxt");
  assert.equal((await runCli(sb, ["new", "nxt"])).code, 0);
  const first = await runCli(sb, ["import", video, "--no-proxy", "--no-hooks"], dir);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /The timeline is empty\. Place the footage: aive cut rough m1 0-0:02\.000 --why "/);
  const json = jsonData(await runCli(sb, ["import", video, "--no-proxy", "--no-hooks", "--json"], dir)) as { next: string | null };
  assert.match(json.next ?? "", /^The timeline is empty\. Place the footage: aive cut rough m1 0-0:02\.000 --why /);
  const cut = await runCli(sb, ["cut", "rough", "m1", "0-1", "--why", "test"], dir);
  assert.equal(cut.code, 0, cut.stderr);
  const after = await runCli(sb, ["import", video, "--no-proxy", "--no-hooks", "--json"], dir);
  assert.equal((jsonData(after) as { next: string | null }).next, null);
  assert.doesNotMatch((await runCli(sb, ["import", video, "--no-proxy", "--no-hooks"], dir)).stdout, /timeline is empty/);
});
