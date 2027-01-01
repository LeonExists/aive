/** `aive doctor` checks whisper-cli, the configured transcript model and (with transcript.gpu) the Metal build. */
import assert from "node:assert/strict";
import { mkdir, symlink, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BIN, cliEnv, makeSandbox, removeSandbox, type Run, type Sandbox } from "./cli-helpers.ts";
import { execFile } from "node:child_process";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const REAL_MODEL = join(ROOT, ".dev", "aive-home", "models", "whisper", "ggml-tiny.en.bin");

let sb: Sandbox;
before(async () => {
  sb = await makeSandbox();
});
after(() => removeSandbox(sb));

/** `aive doctor --json` with extra environment; never rejects. */
function doctor(env: Record<string, string> = {}, args: string[] = []): Promise<Run & { checks: { name: string; ok: boolean; detail: string }[]; hint: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args, "doctor", "--json"], { cwd: sb.work, env: { ...cliEnv(sb), ...env } }, (err, stdout, stderr) => {
      const doc = JSON.parse(stdout) as { ok: boolean; data?: { checks: { name: string; ok: boolean; detail: string }[] }; error?: { hint: string; details: { checks: { name: string; ok: boolean; detail: string }[] } } };
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : -1;
      resolve({ code, stdout, stderr, checks: doc.data?.checks ?? doc.error?.details.checks ?? [], hint: doc.error?.hint ?? "" });
    });
  });
}
const set = (key: string, value: string): Promise<Run> => new Promise((resolve) => execFile(process.execPath, [BIN, "settings", "set", key, value], { cwd: sb.work, env: cliEnv(sb) }, (err, stdout, stderr) => resolve({ code: err === null ? 0 : 1, stdout, stderr })));

describe("aive doctor and whisper", () => {
  it("a missing model is a failed check that names the fetch command; whisper-cli is checked by running it", async () => {
    const r = await doctor();
    assert.equal(r.code, 1);
    const cli = r.checks.find((c) => c.name === "whisper-cli")!;
    const model = r.checks.find((c) => c.name === "whisper model")!;
    assert.equal(cli.ok, true, cli.detail);
    assert.match(cli.detail, /whisper\.cpp|version/i);
    assert.equal(model.ok, false);
    assert.match(model.detail, /"base".*not installed/);
    assert.match(model.detail, /node scripts\/fetch-models\.mjs --models base/);
    assert.equal(r.checks.some((c) => c.name === "whisper gpu"), false, "no GPU check while transcript.gpu is off");
  });

  it("an installed configured model passes", { skip: existsSync(REAL_MODEL) ? false : "tiny.en model not fetched" }, async () => {
    await mkdir(join(sb.home, "models", "whisper"), { recursive: true });
    await symlink(REAL_MODEL, join(sb.home, "models", "whisper", "ggml-tiny.en.bin")).catch(() => copyFile(REAL_MODEL, join(sb.home, "models", "whisper", "ggml-tiny.en.bin")));
    assert.equal((await set("transcript.model", "tiny.en")).code, 0);
    const r = await doctor();
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.checks.find((c) => c.name === "whisper model")!.detail, /tiny\.en/);
  });

  it("a whisper-cli that cannot run is a failed check; with transcript off neither is needed", async () => {
    const r = await doctor({ AIVE_WHISPER_CLI: join(sb.root, "no-such-whisper") });
    assert.equal(r.code, 1);
    const cli = r.checks.find((c) => c.name === "whisper-cli")!;
    assert.equal(cli.ok, false);
    assert.match(cli.detail, /no-such-whisper/);
    assert.match(cli.detail, /dev-setup\.sh/);
    assert.equal((await set("transcript.enabled", "false")).code, 0);
    const off = await doctor({ AIVE_WHISPER_CLI: join(sb.root, "no-such-whisper") });
    assert.equal(off.code, 0, off.stdout);
    assert.deepEqual(off.checks.filter((c) => /whisper|transcript/.test(c.name)).map((c) => [c.name, c.ok]), [["transcript", true]]);
    assert.equal((await set("transcript.enabled", "true")).code, 0);
  });

  it("with transcript.gpu the Metal build is checked too", async () => {
    assert.equal((await set("transcript.gpu", "true")).code, 0);
    const none = await doctor({ AIVE_WHISPER_CLI_METAL: join(sb.root, "no-such-metal") });
    const gpu = none.checks.find((c) => c.name === "whisper gpu")!;
    assert.equal(gpu.ok, false);
    assert.match(gpu.detail, /Metal/);
    assert.match(gpu.detail, /AIVE_WHISPER_METAL=1|--with-metal|transcript\.gpu/);
    assert.equal((await set("transcript.gpu", "false")).code, 0);
  });
});
