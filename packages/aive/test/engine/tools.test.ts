import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { AiveError } from "../../src/core/errors.ts";
import { resolveTool, toolVersion, whisperModelPath } from "../../src/engine/tools.ts";
import { makeTempDir } from "../helpers/media.ts";

const ENV_KEYS = ["AIVE_WHISPER_CLI", "AIVE_WHISPER_CLI_METAL", "AIVE_SOME_TOOL", "AIVE_HOME"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => ENV_KEYS.forEach((k) => (saved[k] = process.env[k])));
afterEach(() =>
  ENV_KEYS.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }),
);

const exe = (n: string): string => (process.platform === "win32" ? `${n}.exe` : n);

test("resolveTool: env beats aive home beats bare name", async () => {
  const home = await makeTempDir("aive-tools-home-");
  try {
    process.env["AIVE_HOME"] = home;
    delete process.env["AIVE_WHISPER_CLI"];
    assert.equal(resolveTool("whisper-cli"), exe("whisper-cli"));

    await mkdir(join(home, "bin"));
    await writeFile(join(home, "bin", exe("whisper-cli")), "");
    assert.equal(resolveTool("whisper-cli"), join(home, "bin", exe("whisper-cli")));

    process.env["AIVE_WHISPER_CLI"] = "/custom/whisper-cli";
    assert.equal(resolveTool("whisper-cli"), "/custom/whisper-cli");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("resolveTool: env var name is upper-cased with dashes turned into underscores; empty env is ignored", () => {
  process.env["AIVE_HOME"] = join("nowhere", "aive-home");
  process.env["AIVE_SOME_TOOL"] = "/x/some-tool";
  assert.equal(resolveTool("some-tool"), "/x/some-tool");
  process.env["AIVE_SOME_TOOL"] = "";
  assert.equal(resolveTool("some-tool"), exe("some-tool"));
});

test("resolveTool: whisper-cli-metal is a separate tool with its own env var", async () => {
  const home = await makeTempDir("aive-tools-metal-");
  try {
    process.env["AIVE_HOME"] = home;
    delete process.env["AIVE_WHISPER_CLI_METAL"];
    process.env["AIVE_WHISPER_CLI"] = "/x/whisper-cli";
    assert.equal(resolveTool("whisper-cli-metal"), exe("whisper-cli-metal"));
    await mkdir(join(home, "bin"));
    await writeFile(join(home, "bin", exe("whisper-cli-metal")), "");
    assert.equal(resolveTool("whisper-cli-metal"), join(home, "bin", exe("whisper-cli-metal")));
    process.env["AIVE_WHISPER_CLI_METAL"] = "/x/whisper-cli-metal";
    assert.equal(resolveTool("whisper-cli-metal"), "/x/whisper-cli-metal");
    assert.equal(resolveTool("whisper-cli"), "/x/whisper-cli");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("whisperModelPath: <aiveHome>/models/whisper/ggml-<model>.bin", () => {
  process.env["AIVE_HOME"] = join("h", "home");
  assert.equal(whisperModelPath("tiny.en"), join("h", "home", "models", "whisper", "ggml-tiny.en.bin"));
});

test("whisperModelPath: rejects names that could escape the models folder", () => {
  process.env["AIVE_HOME"] = join("h", "home");
  for (const bad of ["", "../x", "a/b", "a\\b", "..", "Tiny", "-x", ".en", "a..b", "tiny.en\0"]) {
    assert.throws(() => whisperModelPath(bad), (e: unknown) => e instanceof AiveError && e.code === "MODEL_NAME_INVALID", JSON.stringify(bad));
  }
  assert.equal(whisperModelPath("large-v3-turbo"), join("h", "home", "models", "whisper", "ggml-large-v3-turbo.bin"));
});

test("toolVersion: first line of `--version`, null when the tool is missing or has no version flag", async () => {
  const v = await toolVersion(process.execPath);
  assert.equal(v, process.version);
  assert.equal(await toolVersion(join("does", "not", "exist")), null);
});
