import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { resolveTool, toolVersion, whisperModelPath } from "../../src/engine/tools.ts";
import { makeTempDir } from "../helpers/media.ts";

const cli = resolveTool("whisper-cli");
const model = whisperModelPath("tiny.en");
/** Runs whisper-cli with an argument array and resolves with its exit code and stderr. */
function runCli(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });
}

test("whisper-cli loads the tiny.en model and writes JSON for a speech-free tone", { timeout: 120_000 }, async (t) => {
  // On CI a missing or unrunnable binary/model is a setup bug, not a reason to skip.
  const missing = (reason: string): void => {
    if (process.env["CI"]) assert.fail(reason);
    t.skip(reason);
  };
  if (!(await toolVersion(cli))) return missing("whisper-cli not installed or not runnable (run scripts/dev-setup.sh)");
  if (!existsSync(model)) return missing(`whisper model missing: ${model} (run node scripts/fetch-models.mjs)`);
  const dir = await makeTempDir("aive-whisper-smoke-");
  try {
    const wav = join(dir, "tone.wav");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ar", "16000", "-ac", "1", wav]);
    // -ng: CPU only. CI VMs (macOS especially) have no usable GPU, and this test only proves load + run.
    const out = join(dir, "out");
    const { code, stderr } = await runCli(["-ng", "-m", model, "-f", wav, "-ojf", "-of", out]);
    assert.equal(code, 0, stderr.slice(-1000));
    const json = JSON.parse(await readFile(`${out}.json`, "utf8")) as { transcription: unknown[] };
    assert.ok(Array.isArray(json.transcription), "JSON has a transcription array (possibly empty for a tone)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
