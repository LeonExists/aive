import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { after, before, describe, it } from "node:test";
import { BIN, cliEnv, makeSandbox, removeSandbox, runCli, type Sandbox } from "./cli-helpers.ts";

describe("cli preview", () => {
  let sb: Sandbox;
  before(async () => {
    sb = await makeSandbox();
    await runCli(sb, ["new", "demo"]);
  });
  after(() => removeSandbox(sb));

  // Windows cannot deliver SIGTERM to a child gracefully (kill() ends it hard); the handler there is SIGINT/SIGBREAK.
  it("starts, prints one JSON document with the URL, serves the API and stops cleanly on SIGTERM", { skip: process.platform === "win32" }, async () => {
    const child = spawn(process.execPath, [BIN, "preview", "--no-open", "--port", "0", "--json"], { cwd: `${sb.work}/demo`, env: cliEnv(sb) });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no URL after 15 s; stdout=${stdout} stderr=${stderr}`)), 15_000);
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
        const line = stdout.split("\n").find((l) => l.trim() !== "");
        if (line === undefined || !stdout.includes("\n")) return;
        clearTimeout(timer);
        resolve((JSON.parse(line) as { ok: true; data: { url: string } }).data.url);
      });
      child.on("exit", (code) => reject(new Error(`exited early with ${code}; stderr=${stderr}`)));
    });
    try {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const res = await fetch(new URL("api/state", url));
      assert.equal(res.status, 200);
      const state = (await res.json()) as { ok?: boolean; version?: unknown };
      assert.ok(typeof state === "object" && state !== null);
    } finally {
      child.kill("SIGTERM");
    }
    const [code, signal] = (await once(child, "exit")) as [number | null, string | null];
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(stdout.trim().split("\n").length, 1, "nothing else on stdout");
  });
});
