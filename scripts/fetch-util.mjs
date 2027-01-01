// Shared helpers for the scripts/fetch-*.mjs installers (plain ESM, no dependencies).
// Everything is written under ./.dev; downloads are verified against pinned sha256 values.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEV = join(ROOT, ".dev");
export const BIN_DIR = join(DEV, "bin");
export const DOWNLOADS = join(DEV, "cache", "downloads");

/** `name` with `.exe` appended on Windows. */
export const exeName = (name) => (process.platform === "win32" ? `${name}.exe` : name);

/** Runs a program with an args array (no shell); resolves with exit code and captured output. */
export function run(cmd, args, opts = {}) {
  return new Promise((res) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => res({ code: -1, stdout, stderr: stderr + String(e) }));
    child.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
  });
}

/** Runs a program with its output passed through to ours (long builds); throws on a non-zero exit. */
export function runVisible(cmd, args, opts = {}) {
  return new Promise((res, rej) => {
    const child = spawn(cmd, args, { stdio: "inherit", ...opts });
    child.on("error", rej);
    child.on("close", (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(" ")} exited with ${code}`))));
  });
}

/** True when `p` exists. */
export async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** sha256 (hex) of a file, streamed. */
export async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

/** One download attempt with an overall timeout; returns the sha256 of the saved file. */
async function downloadOnce(url, dest) {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const res = await fetch(url, { redirect: "follow", signal });
  if (!res.ok || !res.body) throw new Error(`download failed: ${url} -> HTTP ${res.status}`);
  const part = `${dest}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(part), { signal });
    await rename(part, dest);
  } finally {
    await rm(part, { force: true });
  }
  return sha256Of(dest);
}

/** Downloads `url` to `dest` (via a .part file), retrying once, and returns its sha256. */
export async function download(url, dest) {
  try {
    return await downloadOnce(url, dest);
  } catch (e) {
    console.warn(`[fetch] download failed (${e instanceof Error ? e.message : e}), retrying once`);
    return downloadOnce(url, dest);
  }
}

/**
 * Makes sure `dest` holds the file at `url` with the pinned `sha256`: reuses a cached copy when its
 * hash matches, otherwise downloads. A mismatch deletes the file and throws.
 */
export async function ensureDownload({ url, dest, sha256, label }) {
  await mkdir(dirname(dest), { recursive: true });
  let actual = (await exists(dest)) ? await sha256Of(dest) : null;
  if (actual !== sha256) {
    console.log(`[${label}] downloading ${url}`);
    actual = await download(url, dest);
  }
  if (actual !== sha256) {
    await rm(dest, { force: true });
    throw new Error(`sha256 mismatch for ${url}: expected ${sha256}, got ${actual}`);
  }
  console.log(`[${label}] sha256 ok (${actual})`);
}

/** Extracts an archive (tar handles .zip, .tar.gz, .tar.xz) into the fresh folder `dir`. */
export async function extract(archive, dir, extraArgs = []) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const r = await run("tar", ["-xf", archive, "-C", dir, ...extraArgs]);
  if (r.code !== 0) throw new Error(`tar failed for ${archive}: ${r.stderr}`);
}

/** Finds a file called `name` anywhere under `dir`. */
export async function findFile(dir, name) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findFile(p, name);
      if (hit) return hit;
    } else if (e.name === name) return p;
  }
  return null;
}
