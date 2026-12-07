/**
 * make-fixtures.mjs
 *
 * Generates test fixture video files in .dev/fixtures/:
 *   - short-20s.mp4   20-second clip for quick manual tries
 *   - long-3h.mp4     3-hour clip for acceptance tests
 *
 * Both are H.264 CFR 640×360 30 fps, AAC 64k mono 48 kHz.
 * Picture: ffmpeg testsrc (draws a running frame counter so cuts are visible).
 * Audio:   tone at 300 + 50·floor(t/600) Hz — pitch steps every 10 minutes.
 *
 * Usage:
 *   source scripts/env.sh && node scripts/make-fixtures.mjs [--force]
 *
 * Env vars:
 *   AIVE_FFMPEG   path to ffmpeg binary (set by env.sh)
 *   AIVE_FFPROBE  path to ffprobe binary (set by env.sh)
 *
 * --force: regenerate even if the files already exist with the right duration.
 *
 * Plain ESM, no npm dependencies.
 */

import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES_DIR = join(ROOT, ".dev", "fixtures");

const FFMPEG = process.env.AIVE_FFMPEG ?? "ffmpeg";
const FFPROBE = process.env.AIVE_FFPROBE ?? "ffprobe";
const FORCE = process.argv.includes("--force");

/** Runs a command with an args array; resolves with { code, stdout, stderr }. */
function run(cmd, args, onStderr) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      onStderr?.(String(d));
    });
    child.on("error", (e) =>
      resolve({ code: -1, stdout, stderr: stderr + String(e) }),
    );
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/**
 * Returns the duration of a video file in seconds via ffprobe,
 * or null if the file does not exist or cannot be probed.
 */
async function probeDuration(filePath) {
  try {
    await stat(filePath);
  } catch {
    return null;
  }
  const r = await run(FFPROBE, [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    filePath,
  ]);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const d = parseFloat(j?.format?.duration ?? "");
    return isNaN(d) ? null : d;
  } catch {
    return null;
  }
}

/**
 * Parses a "time=HH:MM:SS.ms" string from ffmpeg stderr into seconds.
 * Returns null when no such token is found.
 */
function parseTimeToken(text) {
  const m = text.match(/time=(\d+):(\d{2}):(\d{2}\.\d+)/);
  if (!m) return null;
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
}

/**
 * Formats seconds as H:MM:SS for progress display.
 */
function fmtDuration(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Generates a fixture MP4 at `outPath` with the given duration in seconds.
 * Skips generation if the file already exists with the correct duration
 * (within 1 second), unless FORCE is true.
 */
async function makeFixture(label, outPath, durationSecs) {
  const existing = await probeDuration(outPath);
  if (!FORCE && existing !== null && Math.abs(existing - durationSecs) < 1) {
    console.log(`[fixtures] ${label}: already exists (${fmtDuration(existing)}), skipping.`);
    return;
  }
  if (FORCE && existing !== null) {
    console.log(`[fixtures] ${label}: --force, regenerating.`);
  }

  console.log(`[fixtures] ${label}: generating ${fmtDuration(durationSecs)} MP4 → ${outPath}`);
  const startMs = Date.now();
  let lastProgress = "";

  /*
   * Audio expression: a tone whose frequency steps up 50 Hz every 10 minutes.
   *   f(t) = 300 + 50 * floor(t / 600)
   * aevalsrc produces a mono 48 kHz sine wave with aeval.
   * We use 'trunc' because aevalsrc's expr doesn't have floor() in older ffmpeg.
   * sin(2*PI*f*t): t is seconds since start.
   */
  const audioExpr =
    "sin(2*PI*(300+50*trunc(t/600))*t)";

  const args = [
    "-y",
    // Video source: test pattern with running counter
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=640x360:rate=30:duration=${durationSecs}`,
    // Audio source: stepping tone
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=${audioExpr}:s=48000:c=mono:d=${durationSecs}`,
    // Video codec
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "30",
    "-g",
    "300",
    // Force CFR (ffmpeg ≥6 uses -fps_mode; older used -vsync)
    "-fps_mode",
    "cfr",
    // Audio codec
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-ac",
    "1",
    "-ar",
    "48000",
    // Output duration guard
    "-t",
    String(durationSecs),
    outPath,
  ];

  const r = await run(FFMPEG, args, (chunk) => {
    const t = parseTimeToken(chunk);
    if (t !== null) {
      const pct = Math.min(100, Math.round((t / durationSecs) * 100));
      const progress = `  ${fmtDuration(t)} / ${fmtDuration(durationSecs)} (${pct}%)`;
      if (progress !== lastProgress) {
        process.stdout.write(`\r${progress}   `);
        lastProgress = progress;
      }
    }
  });

  // Clear the progress line
  process.stdout.write("\r" + " ".repeat(60) + "\r");

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);

  if (r.code !== 0) {
    console.error(`[fixtures] ${label}: ffmpeg failed (exit ${r.code})`);
    console.error(r.stderr.slice(-2000));
    process.exit(1);
  }

  // Report size
  const st = await stat(outPath);
  const mb = (st.size / (1024 * 1024)).toFixed(1);
  console.log(`[fixtures] ${label}: done in ${elapsedSec}s — ${mb} MB`);
}

// ---- main ----

await mkdir(FIXTURES_DIR, { recursive: true });

// Short fixture first (fast, sanity check that ffmpeg works)
await makeFixture(
  "short-20s",
  join(FIXTURES_DIR, "short-20s.mp4"),
  20,
);

// Long fixture
await makeFixture(
  "long-3h",
  join(FIXTURES_DIR, "long-3h.mp4"),
  3 * 3600,
);

console.log("[fixtures] all done.");
