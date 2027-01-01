/**
 * Locating bundled tool binaries other than ffmpeg (e.g. whisper.cpp's `whisper-cli`),
 * and the whisper model files. Installed by `scripts/fetch-binaries.mjs` / `scripts/fetch-models.mjs`.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AiveError } from "../core/errors.ts";
import { globalPaths } from "../core/paths.ts";

/** Longest time `toolVersion` waits for a tool to answer. */
const VERSION_TIMEOUT_MS = 5000;

/**
 * Path of tool `name`: env `AIVE_<NAME>` (upper-case, `-` → `_`, e.g. AIVE_WHISPER_CLI) →
 * `<aiveHome>/bin/<name>[.exe]` if it exists → bare `name` (PATH). Never throws; callers turn
 * ENOENT into AiveError TOOL_NOT_FOUND with an install hint.
 */
export function resolveTool(name: string): string {
  const fromEnv = process.env[`AIVE_${name.toUpperCase().replaceAll("-", "_")}`];
  if (fromEnv) return fromEnv;
  const file = process.platform === "win32" ? `${name}.exe` : name;
  const local = join(globalPaths().bin, file);
  return existsSync(local) ? local : file;
}

/**
 * Path of the ggml whisper model `model` (e.g. `tiny.en`): `<aiveHome>/models/whisper/ggml-<model>.bin`.
 * @throws AiveError MODEL_NAME_INVALID unless the name matches `/^[a-z0-9][a-z0-9.-]*$/` (no path tricks).
 */
export function whisperModelPath(model: string): string {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(model) || model.includes("..")) {
    throw new AiveError(
      "MODEL_NAME_INVALID",
      `Invalid whisper model name "${model}".`,
      "Use a name like tiny.en, base or large-v3-turbo (lower-case letters, digits, '.' and '-').",
    );
  }
  return join(globalPaths().models, "whisper", `ggml-${model}.bin`);
}

/**
 * First line of `<tool> --version`, or null when the tool cannot be started, exits non-zero,
 * prints nothing or takes longer than 5 s (some tools, e.g. whisper-cli, have no version flag).
 */
export function toolVersion(tool: string): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(tool, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: VERSION_TIMEOUT_MS });
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code === 0 ? (out.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? null) : null));
  });
}
