import { access, copyFile, mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AiveError, isAiveError } from "../core/errors.ts";
import { renameWithRetry } from "../core/fsutil.ts";
import { projectPaths } from "../core/paths.ts";
import type { MediaInfo, MediaRef, Project } from "../core/types.ts";
import { runFfmpeg } from "./ffmpeg.ts";
import { fingerprint } from "./fingerprint.ts";
import { videoDecoderFor } from "./decoders.ts";
import { probeStreams } from "./probe.ts";
import type { ProbeResult } from "./probe.ts";

/** One file handled by {@link importMedia}. */
export interface ImportedMedia {
  id: string;
  ref: MediaRef;
  /** Absolute path of the source file (after copying, if `copy` was set). */
  source: string;
  /** True when the file was already in the project (same fingerprint). */
  reused: boolean;
  /** For reused entries: the reference changed (regenerated or newly normalised file, refreshed info). */
  changed?: boolean;
  /**
   * The preview proxy: "done" (built, or already there), "skipped" (not wanted: proxies are off, or the media has
   * no video) or "pending" (wanted but not built yet).
   */
  proxy: "done" | "skipped" | "pending";
}

/** A point at which the project holds a consistent state worth saving; see {@link ImportOptions.onCheckpoint}. */
export interface ImportCheckpoint {
  id: string;
  /** "registered": the media entry (path, info, normalized copy) is in the project; "proxy": its proxy was built. */
  stage: "registered" | "proxy";
  /** Absolute path of the source file. */
  source: string;
  /** The file was already in the project. */
  reused: boolean;
}

/** Import steps reported through `onProgress`. */
export type ImportStage = "probe" | "normalize" | "proxy" | "copy";

/** Options for {@link importMedia}. */
export interface ImportOptions {
  /** Generate preview proxies for media with video. */
  proxies: boolean;
  /** Proxy height in pixels: an even integer >= 2 (width follows the aspect ratio; sources are never upscaled). */
  proxyHeight: number;
  /** Copy files into `<project>/media/` instead of referencing them in place. */
  copy?: boolean;
  /**
   * Called with the working project (the one {@link importMedia} returns, awaited before it goes on) right after a
   * file is probed and normalised and its entry is in the project (stage "registered"), and again once its proxy
   * exists (stage "proxy"). Persisting the project here makes a long import resumable: when the process dies during
   * the (slow) proxy step, the entry is already saved, and importing the same file again builds only the missing proxy.
   */
  onCheckpoint?(project: Project, checkpoint: ImportCheckpoint): void | Promise<void>;
  /** Progress per media id and stage, `fraction` in 0..1. */
  onProgress?(id: string, stage: ImportStage, fraction: number): void;
  /** Aborting stops the running ffmpeg and rejects with FFMPEG_ABORTED. */
  signal?: AbortSignal;
}

/** Standard frame rates (exact values) a variable-frame-rate source is normalised to, as ffmpeg rationals. */
const STANDARD_RATES: ReadonlyArray<{ fps: number; ratio: string }> = [
  { fps: 24000 / 1001, ratio: "24000/1001" },
  { fps: 24, ratio: "24" },
  { fps: 25, ratio: "25" },
  { fps: 30000 / 1001, ratio: "30000/1001" },
  { fps: 30, ratio: "30" },
  { fps: 50, ratio: "50" },
  { fps: 60000 / 1001, ratio: "60000/1001" },
  { fps: 60, ratio: "60" },
];

/** The standard frame rate closest to `fps`, as an ffmpeg `-r` value. */
export function nearestStandardRate(fps: number): string {
  let best = STANDARD_RATES[0]!;
  for (const r of STANDARD_RATES) if (Math.abs(r.fps - fps) < Math.abs(best.fps - fps)) best = r;
  return best.ratio;
}

/**
 * Target rate for a VFR to CFR conversion: the nominal (`r_frame_rate`) rate when it is itself a
 * standard rate (what the camera was set to), otherwise the standard rate nearest to the average.
 */
export function cfrTargetRate(nominalFps: number | undefined, avgFps: number): string {
  if (nominalFps !== undefined) {
    const hit = STANDARD_RATES.find((r) => Math.abs(r.fps - nominalFps) / r.fps < 0.0005);
    if (hit) return hit.ratio;
  }
  return nearestStandardRate(avgFps);
}

/**
 * Path as stored in the project, always with forward slashes: relative for files inside the
 * project folder (portable when the folder moves), absolute for files outside it (a chain of
 * `../../..` would break as soon as the project moves and is hard to read).
 */
function toProjectPath(projectDir: string, abs: string): string {
  const rel = relative(projectDir, abs);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return (outside ? abs : rel).split(sep).join("/");
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** Next free media id `m<N>`: one above the highest numeric id in use. */
function nextMediaId(media: Record<string, MediaRef>): string {
  let max = 0;
  for (const id of Object.keys(media)) {
    const m = /^m(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `m${max + 1}`;
}

/** Copies `src` into `mediaDir` (via a `.part` file), keeping its name and avoiding collisions (`name-2.ext`). */
async function copyIntoProject(mediaDir: string, src: string): Promise<string> {
  await mkdir(mediaDir, { recursive: true });
  const ext = extname(src);
  const stem = basename(src, ext);
  let dest = join(mediaDir, `${stem}${ext}`);
  for (let n = 2; await exists(dest); n++) dest = join(mediaDir, `${stem}-${n}${ext}`);
  const part = `${dest}.part`;
  try {
    await copyFile(src, part);
    await renameWithRetry(part, dest);
  } finally {
    await rm(part, { force: true });
  }
  return dest;
}

/** Runs ffmpeg writing to `<out>.part.mp4`, then renames to `out`, so a crash or abort never leaves a half file. */
async function encodeAtomically(
  out: string,
  args: (target: string) => string[],
  run: { onSeconds?: (s: number) => void; signal?: AbortSignal },
): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  const ext = extname(out);
  const part = `${out.slice(0, out.length - ext.length)}.part${ext}`;
  try {
    await runFfmpeg(args(part), { onProgress: run.onSeconds, signal: run.signal });
    await renameWithRetry(part, out);
  } finally {
    await rm(part, { force: true });
  }
}

/** Proxy state of a media entry: whether the file exists, and if not whether one was asked for. */
async function proxyState(root: string, ref: MediaRef, wanted: boolean): Promise<ImportedMedia["proxy"]> {
  if (ref.proxy !== undefined && (await exists(join(root, ref.proxy)))) return "done";
  return wanted && ref.info?.hasVideo === true ? "pending" : "skipped";
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/**
 * Imports files into a project: probes them, dedups by fingerprint, optionally copies
 * them into `<project>/media/`, converts variable-frame-rate footage to constant
 * (`.aive/normalized/<id>.mp4`), remuxes video in badly seekable containers (MPEG-TS, MXF, AVI…)
 * into MP4 at the same path (stream copy; re-encode if that fails) and builds preview proxies (`.aive/proxies/<id>.mp4`).
 * Pure with respect to `project`: returns a new object and never writes project.aive.json (`onCheckpoint` lets the caller do so).
 *
 * The VFR to CFR conversion is a full-resolution, 8-bit software (libx264) re-encode: for a
 * 3-hour 4K phone recording it can take hours. Later phases may use a hardware encoder.
 *
 * Files are processed one after another: probe, normalise, register (checkpoint), then proxy (checkpoint). If one
 * fails (or `signal` aborts), the error is thrown and the outputs of the files finished before it remain on disk
 * (and, with `onCheckpoint`, in the project); running the import again completes what is missing.
 * @throws AiveError MEDIA_NOT_FOUND / MEDIA_UNREADABLE / MEDIA_UNSUPPORTED for bad inputs,
 *   PROXY_HEIGHT_INVALID, FFMPEG_FAILED on conversion errors, FFMPEG_ABORTED when cancelled.
 */
export async function importMedia(
  projectDir: string,
  project: Project,
  files: string[],
  opts: ImportOptions,
): Promise<{ project: Project; imported: ImportedMedia[] }> {
  if (opts.proxies && !(Number.isInteger(opts.proxyHeight) && opts.proxyHeight >= 2 && opts.proxyHeight % 2 === 0)) {
    throw new AiveError("PROXY_HEIGHT_INVALID", `Proxy height must be an even integer of at least 2, got ${opts.proxyHeight}.`,
      "Set a value such as 360 or 540 in the proxy height setting.", { proxyHeight: opts.proxyHeight });
  }
  const root = resolve(projectDir);
  const paths = projectPaths(root);
  const next: Project = structuredClone(project);
  const imported: ImportedMedia[] = [];
  const report = (id: string, stage: ImportStage, fraction: number): void => opts.onProgress?.(id, stage, clamp01(fraction));
  const throwIfAborted = (): void => {
    if (opts.signal?.aborted) throw new AiveError("FFMPEG_ABORTED", "The import was cancelled.", "Run the import again.");
  };

  /**
   * Builds the normalized copy of `source` by re-encoding: constant frame rate, clean timestamps
   * from 0. Sources with alpha become lossless PNG in MOV (alpha kept), others H.264 in MP4.
   * Returns its project-relative path.
   */
  async function normalize(id: string, source: string, p: ProbeResult): Promise<string> {
    const { info } = p;
    const alpha = info.hasAlpha === true;
    const name = `${id}.${alpha ? "mov" : "mp4"}`;
    const decoder = await videoDecoderFor(info, source);
    const rate = info.vfr || p.nominalRate === undefined ? cfrTargetRate(p.nominalFps, info.fps ?? 30) : p.nominalRate;
    report(id, "normalize", 0);
    await encodeAtomically(
      join(paths.normalized, name),
      (out) => [
        "-y", ...(decoder ? ["-c:v", decoder] : []), "-i", source, "-map", `0:${p.videoStreamIndex ?? "v:0"}`, "-map", "0:a:0?",
        "-fps_mode", "cfr", "-r", rate,
        ...(alpha ? ["-c:v", "png", "-pix_fmt", "rgba"] : ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p"]),
        "-c:a", "aac", "-b:a", "192k", "-avoid_negative_ts", "make_zero",
        ...(alpha ? ["-f", "mov"] : ["-movflags", "+faststart", "-f", "mp4"]), out,
      ],
      { onSeconds: (s) => report(id, "normalize", info.duration > 0 ? s / info.duration : 0), signal: opts.signal },
    );
    report(id, "normalize", 1);
    return `.aive/normalized/${name}`;
  }

  /**
   * Copies the streams of a file whose only problem is its container (MPEG-TS, MXF, AVI, …) into
   * an MP4 without re-encoding, so frame-exact seeking works. Falls back to {@link normalize} when
   * the codecs cannot go into MP4 or the remux is still not clean. Returns the project-relative path.
   */
  async function remux(id: string, source: string, p: ProbeResult): Promise<string> {
    report(id, "normalize", 0);
    const rel = `.aive/normalized/${id}.mp4`;
    try {
      await encodeAtomically(
        join(paths.normalized, `${id}.mp4`),
        (out) => [
          "-y", "-i", source, "-map", `0:${p.videoStreamIndex ?? "v:0"}`, "-map", "0:a:0?",
          "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", "-f", "mp4", out,
        ],
        { onSeconds: (s) => report(id, "normalize", p.info.duration > 0 ? s / p.info.duration : 0), signal: opts.signal },
      );
      if ((await probeStreams(join(root, rel), { fingerprint: "-" })).unclean.length > 0) return normalize(id, source, p);
    } catch (err) {
      if (isAiveError(err) && err.code === "FFMPEG_ABORTED") throw err;
      return normalize(id, source, p);
    }
    report(id, "normalize", 1);
    return rel;
  }

  /**
   * Builds `.aive/normalized/<id>.*` when the video is not clean (see `uncleanReasons` in probe.ts):
   * a remux when only the container is the problem, otherwise a re-encode. Undefined when clean.
   */
  async function buildNormalized(id: string, source: string, p: ProbeResult): Promise<string | undefined> {
    if (!p.info.hasVideo || p.unclean.length === 0) return undefined;
    const onlyContainer = p.unclean.every((why) => why.startsWith("container "));
    return onlyContainer && !p.info.hasAlpha ? remux(id, source, p) : normalize(id, source, p);
  }

  /**
   * Builds the preview proxy from `source` (video stream spec `videoMap`, e.g. "1" or "v:0");
   * returns its project-relative path. The scale filter never upscales and keeps the height even.
   */
  async function makeProxy(id: string, source: string, videoMap: string, info: MediaInfo): Promise<string> {
    const rel = `.aive/proxies/${id}.mp4`;
    report(id, "proxy", 0);
    await encodeAtomically(
      join(paths.proxies, `${id}.mp4`),
      (out) => [
        "-y", "-i", source, "-map", `0:${videoMap}`, ...(info.hasAudio ? ["-map", "0:a:0?"] : []),
        "-vf", `scale=-2:'min(${opts.proxyHeight},trunc(ih/2)*2)'`,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-g", String(Math.max(1, Math.round(info.fps ?? 30))),
        ...(info.hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : []),
        "-movflags", "+faststart", "-f", "mp4", out,
      ],
      { onSeconds: (s) => report(id, "proxy", info.duration > 0 ? s / info.duration : 0), signal: opts.signal },
    );
    report(id, "proxy", 1);
    return rel;
  }

  for (const file of files) {
    throwIfAborted();
    const abs = resolve(file);
    const fileStat = await stat(abs).catch(() => undefined);
    if (!fileStat?.isFile()) {
      throw new AiveError("MEDIA_NOT_FOUND", `Media file not found: ${abs}`, "Check the path, or import the file again.", { file: abs });
    }
    const fp = await fingerprint(abs);
    const existingId = Object.keys(next.media).find((k) => next.media[k]?.info?.fingerprint === fp);

    if (existingId !== undefined) {
      // Already imported: regenerate derived files that went missing, normalise media imported before
      // the cleanliness checks existed, and refresh info that lacks the fields the compositor needs.
      const ref = next.media[existingId]!;
      const before = JSON.stringify(ref);
      const stored = resolve(root, ref.path);
      const source = (await exists(stored)) ? stored : abs;
      const missingNormalized = ref.normalized !== undefined && !(await exists(join(root, ref.normalized)));
      // Imported before the stream facts existed: also never checked for cleanliness.
      const legacyInfo = ref.info?.hasVideo === true && (ref.info.videoStream === undefined || ref.info.colorMatrix === undefined || ref.info.startTime === undefined);
      const mayBeUnclean = legacyInfo && ref.normalized === undefined;
      let needProxy = opts.proxies && ref.info?.hasVideo === true && (ref.proxy === undefined || !(await exists(join(root, ref.proxy))));
      if (missingNormalized || legacyInfo || mayBeUnclean || needProxy) {
        report(existingId, "probe", 0);
        const sp = await probeStreams(source, { fingerprint: fp });
        report(existingId, "probe", 1);
        const fresh = missingNormalized || mayBeUnclean ? await buildNormalized(existingId, source, sp) : undefined;
        if (missingNormalized && fresh === undefined) ref.normalized = await normalize(existingId, source, sp);
        else if (fresh !== undefined) ref.normalized = fresh;
        if (fresh !== undefined || missingNormalized) {
          // Describe the file that is actually used, keep the original's fingerprint; the old proxy is stale.
          delete ref.proxy;
          ref.info = (await probeStreams(join(root, ref.normalized!), { fingerprint: fp })).info;
          needProxy = opts.proxies;
        } else if (ref.normalized === undefined) {
          ref.info = sp.info;
        } else if (legacyInfo) {
          ref.info = (await probeStreams(join(root, ref.normalized), { fingerprint: fp })).info;
        }
        if (JSON.stringify(ref) !== before) await opts.onCheckpoint?.(next, { id: existingId, stage: "registered", source, reused: true });
        if (needProxy && ref.info?.hasVideo) {
          // The proxy is built from the normalized copy when there is one (it has a single video stream).
          const from = ref.normalized ? join(root, ref.normalized) : source;
          const videoMap = ref.normalized ? "v:0" : String(sp.videoStreamIndex ?? "v:0");
          ref.proxy = await makeProxy(existingId, from, videoMap, ref.info);
          await opts.onCheckpoint?.(next, { id: existingId, stage: "proxy", source, reused: true });
        }
      }
      imported.push({ id: existingId, ref, source, reused: true, changed: JSON.stringify(ref) !== before, proxy: await proxyState(root, ref, opts.proxies) });
      continue;
    }

    const id = nextMediaId(next.media);
    // Probe the original first: a bad file must not leave a copy behind.
    report(id, "probe", 0);
    const sp = await probeStreams(abs, { fingerprint: fp });
    report(id, "probe", 1);

    let source = abs;
    if (opts.copy) {
      throwIfAborted();
      report(id, "copy", 0);
      source = await copyIntoProject(paths.media, abs);
      report(id, "copy", 1);
    }

    const ref: MediaRef = { path: toProjectPath(root, source), info: sp.info };
    let proxySource = source;
    let videoMap = String(sp.videoStreamIndex ?? "v:0");
    const normalized = await buildNormalized(id, source, sp);
    if (normalized !== undefined) {
      ref.normalized = normalized;
      proxySource = join(root, ref.normalized);
      videoMap = "v:0";
      // Describe the file that is actually used, but keep the original's fingerprint.
      ref.info = (await probeStreams(proxySource, { fingerprint: fp })).info;
    }
    // Register before the slow proxy step, so an interrupted import has saved the entry (see onCheckpoint).
    next.media[id] = ref;
    await opts.onCheckpoint?.(next, { id, stage: "registered", source, reused: false });
    if (opts.proxies && ref.info?.hasVideo) {
      ref.proxy = await makeProxy(id, proxySource, videoMap, ref.info);
      await opts.onCheckpoint?.(next, { id, stage: "proxy", source, reused: false });
    }
    imported.push({ id, ref, source, reused: false, proxy: await proxyState(root, ref, opts.proxies) });
  }
  return { project: next, imported };
}
