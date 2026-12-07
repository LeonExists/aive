/** Helpers for CLI tests: run the real `aive` entry point as a subprocess. */
import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/media.ts";

/** Absolute path of `bin/aive.mjs`. */
export const BIN = fileURLToPath(new URL("../../bin/aive.mjs", import.meta.url));

/** What a finished CLI run produced. */
export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** A scratch area: a temp root, a separate AIVE_HOME and a working directory. Remove with `rm(root, { recursive: true })`. */
export interface Sandbox {
  root: string;
  home: string;
  work: string;
}

/** Creates a sandbox under the test temp dir. */
export async function makeSandbox(): Promise<Sandbox> {
  const root = await makeTempDir("aive-cli-");
  const home = join(root, "home");
  const work = join(root, "work");
  await mkdir(home, { recursive: true });
  await mkdir(work, { recursive: true });
  return { root, home, work };
}

/** Removes a sandbox. */
export function removeSandbox(sb: Sandbox): Promise<void> {
  return rm(sb.root, { recursive: true, force: true });
}

/** Environment for a CLI child: the current one with AIVE_HOME pointing into the sandbox. */
export function cliEnv(sb: Sandbox): NodeJS.ProcessEnv {
  return { ...process.env, AIVE_HOME: sb.home, AIVE_DEBUG: "" };
}

/** Runs `aive <args>` in `cwd` and resolves with the exit code and both output streams (never rejects on a non-zero exit). */
export function runCli(sb: Sandbox, args: string[], cwd: string = sb.work): Promise<Run> {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { cwd, env: cliEnv(sb), maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

/** The `data` of a successful `--json` run; fails when stdout is not exactly one `{ ok: true }` document. */
export function jsonData(run: Run): unknown {
  const doc = JSON.parse(run.stdout) as { ok: boolean; data: unknown };
  if (doc.ok !== true) throw new Error(`expected ok:true, got ${run.stdout}`);
  return doc.data;
}
