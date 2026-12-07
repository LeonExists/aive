import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { AiveError } from "../core/errors.ts";
import { globalPaths } from "../core/paths.ts";
import { resolveBinaries, runFfmpeg } from "./ffmpeg.ts";

/** Kind of video encoder. */
export type EncoderKind = "nvenc" | "videotoolbox" | "qsv" | "cpu";

/** One usable encoder. */
export interface EncoderInfo {
  kind: EncoderKind;
  codec: "h264" | "h265";
  /** ffmpeg encoder name, e.g. `h264_videotoolbox`. */
  name: string;
  /** True for GPU/ASIC encoders. */
  hardware: boolean;
}

/** Quality preset for {@link encoderArgs}. */
export type EncodeQuality = "high" | "medium" | "draft";

/** Every encoder we know about. One is reported only if ffmpeg lists it (and, for hardware, a test encode works). */
const CANDIDATES: readonly EncoderInfo[] = [
  { kind: "nvenc", codec: "h264", name: "h264_nvenc", hardware: true },
  { kind: "nvenc", codec: "h265", name: "hevc_nvenc", hardware: true },
  { kind: "videotoolbox", codec: "h264", name: "h264_videotoolbox", hardware: true },
  { kind: "videotoolbox", codec: "h265", name: "hevc_videotoolbox", hardware: true },
  { kind: "qsv", codec: "h264", name: "h264_qsv", hardware: true },
  { kind: "qsv", codec: "h265", name: "hevc_qsv", hardware: true },
  { kind: "cpu", codec: "h264", name: "libx264", hardware: false },
  { kind: "cpu", codec: "h265", name: "libx265", hardware: false },
];

/** Max time a hardware test encode may take (drivers load slowly on Windows). */
const TEST_ENCODE_TIMEOUT_MS = process.platform === "win32" ? 30_000 : 10_000;

/** How long a cached detection result stays valid. */
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Runs `ffmpeg -encoders` and returns the set of encoder names it lists. */
function listEncoderNames(ffmpeg: string): Promise<Set<string>> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-hide_banner", "-encoders"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const out: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", (e) => reject(new AiveError("FFMPEG_NOT_FOUND", `ffmpeg was not found (tried "${ffmpeg}").`,
      "Install ffmpeg, put it on PATH, or set AIVE_FFMPEG to its full path.", { ffmpeg, cause: String(e) })));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new AiveError("FFMPEG_FAILED", `\`ffmpeg -encoders\` exited with code ${code}.`,
          "ffmpeg is installed but broken; reinstall it or set AIVE_FFMPEG to a working build.", { ffmpeg }));
        return;
      }
      const names = new Set<string>();
      for (const line of Buffer.concat(out).toString("utf8").split(/\r?\n/)) {
        const m = /^\s*V\S*\s+(\S+)/.exec(line);
        if (m?.[1]) names.add(m[1]);
      }
      resolve(names);
    });
  });
}

/** Outcome of a test encode. */
type TestResult = "ok" | "failed" | "timeout";

/** Runs a 5-frame test encode with the exact flags a render would use (`encoderArgs(c, "medium")`). */
async function testEncode(candidate: EncoderInfo): Promise<TestResult> {
  try {
    await runFfmpeg(
      ["-f", "lavfi", "-i", "color=c=black:s=256x256:r=30", "-frames:v", "5", ...encoderArgs(candidate, "medium"), "-f", "null", "-"],
      { signal: AbortSignal.timeout(TEST_ENCODE_TIMEOUT_MS) },
    );
    return "ok";
  } catch (err) {
    return err instanceof AiveError && err.code === "FFMPEG_ABORTED" ? "timeout" : "failed";
  }
}

/** Finds a bare executable name on PATH (adds `.exe` on Windows); returns the input if it has a directory. */
function locateExecutable(bin: string): string | undefined {
  if (isAbsolute(bin) || dirname(bin) !== ".") return bin;
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const candidate = join(dir, bin);
    if (dir && existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Cache key identifying one ffmpeg build: path + size + mtime. Undefined when it cannot be stat'ed. */
async function cacheKey(ffmpeg: string): Promise<string | undefined> {
  const located = locateExecutable(ffmpeg);
  if (!located) return undefined;
  try {
    const s = await stat(located);
    return `${located}|${s.size}|${s.mtimeMs}`;
  } catch {
    return undefined;
  }
}

interface EncoderCache {
  key: string;
  /** Epoch milliseconds of the detection. */
  detectedAt: number;
  encoders: EncoderInfo[];
}

/**
 * Detects the usable H.264/H.265 encoders: parses `ffmpeg -encoders` (an encoder must be listed
 * there, so LGPL builds without libx264 simply lack the CPU encoder) and confirms each hardware
 * encoder with a tiny test encode using the real render flags. Test encodes run one after another
 * (GPU drivers dislike parallel sessions). The result is cached in `<aiveHome>/cache/encoders.json`
 * for 7 days, keyed by the ffmpeg binary (path, size, mtime), and not cached when a test timed out.
 * Pass `refresh: true` to ignore the cache.
 * @throws AiveError FFMPEG_NOT_FOUND / FFMPEG_FAILED when ffmpeg cannot list its encoders.
 */
export async function detectEncoders(opts: { refresh?: boolean } = {}): Promise<EncoderInfo[]> {
  const { ffmpeg } = resolveBinaries();
  const key = await cacheKey(ffmpeg);
  const cacheFile = join(globalPaths().cache, "encoders.json");

  if (key && !opts.refresh) {
    try {
      const cached = JSON.parse(await readFile(cacheFile, "utf8")) as EncoderCache;
      const age = Date.now() - cached.detectedAt;
      if (cached.key === key && Array.isArray(cached.encoders) && age >= 0 && age < CACHE_TTL_MS) return cached.encoders;
    } catch {
      // no or unreadable cache: detect again
    }
  }

  const listed = await listEncoderNames(ffmpeg);
  const encoders: EncoderInfo[] = [];
  let timedOut = false;
  for (const c of CANDIDATES) {
    if (!listed.has(c.name)) continue;
    if (c.hardware) {
      const result = await testEncode(c);
      if (result === "timeout") timedOut = true;
      if (result !== "ok") continue;
    }
    encoders.push({ ...c });
  }

  if (key && !timedOut) {
    try {
      await mkdir(dirname(cacheFile), { recursive: true });
      await writeFile(cacheFile, JSON.stringify({ key, detectedAt: Date.now(), encoders } satisfies EncoderCache, null, 2));
    } catch {
      // a read-only home must not break rendering
    }
  }
  return encoders;
}

/** Preferred hardware encoder order per platform. */
function platformOrder(): EncoderKind[] {
  return process.platform === "darwin" ? ["videotoolbox"] : ["nvenc", "qsv"];
}

/**
 * Chooses an encoder. `auto` takes the first working hardware encoder in platform order
 * (macOS: VideoToolbox; Windows/Linux: NVENC, QSV) and falls back to the CPU encoder.
 * `detect` is a test seam; it defaults to {@link detectEncoders}.
 * @throws AiveError ENCODER_UNAVAILABLE when the preference (or, for auto, every encoder) is not available here.
 */
export async function pickEncoder(
  pref: "auto" | EncoderKind,
  codec: "h264" | "h265",
  detect: () => Promise<EncoderInfo[]> = detectEncoders,
): Promise<EncoderInfo> {
  const available = (await detect()).filter((e) => e.codec === codec);
  const order: EncoderKind[] = pref === "auto" ? [...platformOrder(), "cpu"] : [pref];
  for (const kind of order) {
    const hit = available.find((e) => e.kind === kind);
    if (hit) return hit;
  }
  const kinds = available.map((e) => e.kind).join(", ") || "none";
  throw new AiveError("ENCODER_UNAVAILABLE", `Encoder "${pref}" is not available for ${codec} on this machine.`,
    `Available: ${kinds}. Run \`aive settings set render.encoder auto\` to pick the best one automatically.`,
    { pref, codec, available: available.map((e) => e.kind) });
}

/**
 * ffmpeg output arguments for an encoder at a quality level (always includes
 * `-c:v <name>` and `-pix_fmt yuv420p`).
 *
 * | encoder      | high / medium / draft                                              |
 * |--------------|--------------------------------------------------------------------|
 * | libx264      | `-preset medium/fast/veryfast`, `-crf 18/21/26`                    |
 * | libx265      | same presets, `-crf 20/24/28`, `-tag:v hvc1`                       |
 * | videotoolbox | `-q:v 70/60/45` (+ `-tag:v hvc1` for hevc)                          |
 * | nvenc        | `-preset p5/p4/p2 -rc vbr -cq 19/23/28 -b:v 0` (+ hvc1 for hevc)    |
 * | qsv          | `-global_quality 20/24/28` (+ hvc1 for hevc)                        |
 */
export function encoderArgs(enc: EncoderInfo, quality: EncodeQuality): string[] {
  const i = { high: 0, medium: 1, draft: 2 }[quality];
  const pick = <T>(values: [T, T, T]): T => values[i] as T;
  const base = ["-c:v", enc.name, "-pix_fmt", "yuv420p"];
  const hvc1 = enc.codec === "h265" ? ["-tag:v", "hvc1"] : []; // Apple players only open hvc1-tagged HEVC in MP4
  switch (enc.kind) {
    case "cpu": {
      const preset = pick(["medium", "fast", "veryfast"]);
      const crf = enc.codec === "h264" ? pick(["18", "21", "26"]) : pick(["20", "24", "28"]);
      return [...base, "-preset", preset, "-crf", crf, ...hvc1];
    }
    case "videotoolbox":
      return [...base, "-q:v", pick(["70", "60", "45"]), ...hvc1];
    case "nvenc":
      return [...base, "-preset", pick(["p5", "p4", "p2"]), "-rc", "vbr", "-cq", pick(["19", "23", "28"]), "-b:v", "0", ...hvc1];
    case "qsv":
      return [...base, "-global_quality", pick(["20", "24", "28"]), ...hvc1];
  }
}
