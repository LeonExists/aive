// Fetches pinned ffmpeg + ffprobe + whisper-cli into ./.dev/bin (plain ESM, no dependencies).
// Run with the project-local Node:  node scripts/fetch-binaries.mjs
// Add a platform by adding an entry to PLATFORMS (Windows/Linux: task T13).
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { installWhisper } from "./fetch-whisper.mjs";
import { BIN_DIR, DOWNLOADS, ensureDownload, exeName, exists, extract, findFile, run } from "./fetch-util.mjs";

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
  // Linux has no durable ffmpeg 9.x release host: BtbN autobuild tags are pruned after a few weeks.
  // So several pinned candidates are tried in order; a pruned URL (404) falls through to the next.
  // Refresh the first one now and then (gh api repos/BtbN/FFmpeg-Builds/releases; verify the hash
  // against that release's checksums.sha256). johnvansickle.com 7.0.2 is the long-lived fallback.
  "linux-x64": [
    btbnLinux("autobuild-2027-01-01-12-40", "ffmpeg-n9.1-71-g6642cd76fc-linux64-gpl-9.1.tar.xz", "a5f3c9e656a67604a86d818a5969d95eba7da92312153ad24996a2d3a5460755"),
    {
      version: "7.0.2",
      files: ["ffmpeg", "ffprobe"].map((exe) => ({
        exe,
        archive: "ffmpeg-7.0.2-amd64-static.tar.xz",
        url: "https://johnvansickle.com/ffmpeg/releases/ffmpeg-7.0.2-amd64-static.tar.xz",
        fallbackUrl: "https://johnvansickle.com/ffmpeg/old-releases/ffmpeg-7.0.2-amd64-static.tar.xz",
        sha256: "abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67",
      })),
    },
  ],
};

/** A BtbN autobuild candidate (ffmpeg and ffprobe come from the same archive). */
function btbnLinux(tag, asset, sha256) {
  const url = `https://github.com/BtbN/FFmpeg-Builds/releases/download/${tag}/${asset}`;
  return { version: "9.1", files: ["ffmpeg", "ffprobe"].map((exe) => ({ exe, archive: asset, url, sha256 })) };
}

const key = `${process.platform}-${process.arch}`;
const candidates = [PLATFORMS[key]].flat().filter(Boolean);
let entry = candidates[0];
if (!entry) {
  console.error(`[ffmpeg] no pinned ffmpeg build for ${key} yet; add one to PLATFORMS in scripts/fetch-binaries.mjs`);
  process.exit(1);
}

async function alreadyInstalled() {
  for (const c of candidates) {
    if (await installedAs(c)) {
      entry = c;
      return true;
    }
  }
  return false;
}

async function installedAs(entry) {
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

/** Install the first candidate whose download still exists (older pins get pruned upstream). */
async function install() {
  let lastErr;
  for (const c of candidates) {
    try {
      await installEntry(c);
      entry = c;
      return;
    } catch (err) {
      lastErr = err;
      if (candidates.length > 1) console.warn(`[ffmpeg] ${c.version} candidate failed (${err.message}); trying the next pinned build`);
    }
  }
  throw lastErr;
}

async function installEntry(entry) {
  await mkdir(BIN_DIR, { recursive: true });
  await mkdir(DOWNLOADS, { recursive: true });
  for (const f of entry.files) {
    const archive = join(DOWNLOADS, f.archive);
    try {
      await ensureDownload({ url: f.url, dest: archive, sha256: f.sha256, label: "ffmpeg" });
    } catch (err) {
      if (!f.fallbackUrl) throw err;
      await ensureDownload({ url: f.fallbackUrl, dest: archive, sha256: f.sha256, label: "ffmpeg" });
    }
    const extractDir = join(DOWNLOADS, `extract-${f.exe}`);
    await extract(archive, extractDir);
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

// whisper.cpp (speech-to-text) lives in its own module; it skips itself when already installed.
await installWhisper();
