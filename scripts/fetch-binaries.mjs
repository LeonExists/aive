// Fetches pinned ffmpeg + ffprobe into ./.dev/bin (plain ESM, no dependencies).
// Run with the project-local Node:  node scripts/fetch-binaries.mjs
// Add a platform by adding an entry to PLATFORMS (Windows/Linux: task T13).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_DIR = join(ROOT, ".dev", "bin");
const DOWNLOADS = join(ROOT, ".dev", "cache", "downloads");
const STAMP = join(BIN_DIR, ".installed.json");

/**
 * Pinned builds per `${process.platform}-${process.arch}`.
 * `archive` is the downloaded zip; `exe` is the file name inside it (and in .dev/bin).
 */
const PLATFORMS = {
  "darwin-arm64": {
    version: "9.1",
    files: [
      {
        exe: "ffmpeg",
        archive: "ffmpeg-9.1-darwin-arm64.zip",
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip",
        sha256: "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1",
      },
      {
        exe: "ffprobe",
        archive: "ffprobe-9.1-darwin-arm64.zip",
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip",
        sha256: "6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd",
      },
    ],
  },

  // Source: GyanD/codexffmpeg v9.1 (tagged release — immutable URL)
  //   https://github.com/GyanD/codexffmpeg/releases/tag/9.1
  //   essentials_build: GPL v3, static, includes libx264 (verified via README.txt inside zip).
  //   Both ffmpeg.exe and ffprobe.exe live in ffmpeg-9.1-essentials_build/bin/ inside the zip.
  //   The same zip is listed for both entries; findFile locates each .exe independently.
  "win32-x64": {
    version: "9.1",
    files: [
      {
        exe: "ffmpeg",
        archive: "ffmpeg-9.1-win32-x64.zip",
        url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
        sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
      },
      {
        exe: "ffprobe",
        archive: "ffmpeg-9.1-win32-x64.zip",
        url: "https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip",
        sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
      },
    ],
  },

  // Source: BtbN/FFmpeg-Builds autobuild-2026-12-07-13-42 (tagged release — immutable URL)
  //   https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-12-07-13-42
  //   GPL static build (n9.1-12-g79619c55e3); includes libx264 (GPL guarantees it).
  //   Both ffmpeg and ffprobe live in ffmpeg-n9.1-12-g79619c55e3-linux64-gpl-9.1/bin/ inside the tar.xz.
  //   tar -xf works on Linux runners (libarchive handles .tar.xz natively).
  "linux-x64": {
    version: "9.1",
    files: [
      {
        exe: "ffmpeg",
        archive: "ffmpeg-n9.1-linux-x64.tar.xz",
        url: "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-07-13-42/ffmpeg-n9.1-12-g79619c55e3-linux64-gpl-9.1.tar.xz",
        sha256: "1457804afa34a9fd0b68b1736ca6c76d0c36cb91748e3128e53d32adb2ed4a11",
      },
      {
        exe: "ffprobe",
        archive: "ffmpeg-n9.1-linux-x64.tar.xz",
        url: "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-12-07-13-42/ffmpeg-n9.1-12-g79619c55e3-linux64-gpl-9.1.tar.xz",
        sha256: "1457804afa34a9fd0b68b1736ca6c76d0c36cb91748e3128e53d32adb2ed4a11",
      },
    ],
  },
};

const key = `${process.platform}-${process.arch}`;
const entry = PLATFORMS[key];
if (!entry) {
  console.error(`[ffmpeg] no pinned ffmpeg build for ${key} yet; add one to PLATFORMS in scripts/fetch-binaries.mjs`);
  process.exit(1);
}
const exeName = (name) => (process.platform === "win32" ? `${name}.exe` : name);

/** Runs a program with an args array (no shell); resolves with exit code and captured output. */
function run(cmd, args) {
  return new Promise((res) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => res({ code: -1, stdout, stderr: stderr + String(e) }));
    child.on("close", (code) => res({ code: code ?? -1, stdout, stderr }));
  });
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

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
async function download(url, dest) {
  try {
    return await downloadOnce(url, dest);
  } catch (e) {
    console.warn(`[ffmpeg] download failed (${e instanceof Error ? e.message : e}), retrying once`);
    return downloadOnce(url, dest);
  }
}

/** Finds a file called `name` anywhere under `dir`. */
async function findFile(dir, name) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const hit = await findFile(p, name);
      if (hit) return hit;
    } else if (e.name === name) return p;
  }
  return null;
}

async function alreadyInstalled() {
  try {
    const stamp = JSON.parse(await readFile(STAMP, "utf8"));
    if (stamp.platform !== key || stamp.version !== entry.version) return false;
    for (const f of entry.files) {
      if (stamp.sha256?.[f.exe] !== f.sha256) return false;
      if (!(await exists(join(BIN_DIR, exeName(f.exe))))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function install() {
  await mkdir(BIN_DIR, { recursive: true });
  await mkdir(DOWNLOADS, { recursive: true });
  for (const f of entry.files) {
    const archive = join(DOWNLOADS, f.archive);
    let actual = (await exists(archive)) ? await sha256Of(archive) : null;
    if (actual !== f.sha256) {
      console.log(`[ffmpeg] downloading ${f.url}`);
      actual = await download(f.url, archive);
    }
    if (actual !== f.sha256) {
      await rm(archive, { force: true });
      throw new Error(`sha256 mismatch for ${f.url}: expected ${f.sha256}, got ${actual}`);
    }
    console.log(`[ffmpeg] sha256 ok: ${f.exe} (${actual})`);

    const extractDir = join(DOWNLOADS, `extract-${f.exe}`);
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });
    const tar = await run("tar", ["-xf", archive, "-C", extractDir]);
    if (tar.code !== 0) throw new Error(`tar failed for ${f.archive}: ${tar.stderr}`);
    const found = await findFile(extractDir, exeName(f.exe));
    if (!found) throw new Error(`${exeName(f.exe)} not found inside ${f.archive}`);
    const target = join(BIN_DIR, exeName(f.exe));
    await rm(target, { force: true });
    await rename(found, target);
    await chmod(target, 0o755);
    await rm(extractDir, { recursive: true, force: true });
  }
  await writeFile(
    STAMP,
    JSON.stringify(
      { platform: key, version: entry.version, sha256: Object.fromEntries(entry.files.map((f) => [f.exe, f.sha256])) },
      null,
      2,
    ) + "\n",
  );
}

/** Runs ffmpeg; if macOS quarantined it, clears the flag on the project-local file and retries. */
async function runFfmpeg(args) {
  const ffmpeg = join(BIN_DIR, exeName("ffmpeg"));
  let r = await run(ffmpeg, args);
  if (r.code !== 0 && process.platform === "darwin") {
    for (const f of entry.files) {
      await run("xattr", ["-d", "com.apple.quarantine", join(BIN_DIR, exeName(f.exe))]);
    }
    r = await run(ffmpeg, args);
  }
  return r;
}

if (await alreadyInstalled()) {
  console.log(`[ffmpeg] ${entry.version} already installed in ${BIN_DIR}`);
} else {
  await install();
}

const version = await runFfmpeg(["-version"]);
if (version.code !== 0) {
  console.error(`[ffmpeg] cannot run ffmpeg: ${version.stderr}`);
  process.exit(1);
}
console.log(`[ffmpeg] ${version.stdout.split("\n")[0]}`);
const probe = await run(join(BIN_DIR, exeName("ffprobe")), ["-version"]);
console.log(`[ffprobe] ${probe.code === 0 ? probe.stdout.split("\n")[0] : `FAILED: ${probe.stderr}`}`);
if (probe.code !== 0) process.exit(1);

const enc = await runFfmpeg(["-hide_banner", "-encoders"]);
for (const name of ["h264_videotoolbox", "libx264"]) {
  const has = new RegExp(`\\s${name}\\s`).test(enc.stdout);
  if (has) console.log(`[ffmpeg] encoder ${name}: present`);
  else console.warn(`[ffmpeg] WARNING: encoder ${name} not found${name === "h264_videotoolbox" ? " (hardware encode unavailable)" : ""}`);
}
