/**
 * Index scan (SPEC §3.5): shot boundaries and index thumbnails from ONE decode pass.
 *
 * ffmpeg decodes the proxy (or the source) in software, scales each frame down, runs `scdet` on every frame
 * (events arrive as stderr lines) and emits frames at a scan rate as raw RGBA on stdout. The frames are picked with `select`
 * (the first frame at or after each slot), not resampled with `fps`, so every thumbnail is a real source frame and is
 * labelled with its real presentation time (`showinfo`); `fps` would repeat or shift frames by up to a slot. Frames the index needs
 * (one per 1/baseFps seconds and the first frame just after each shot start) are encoded to PNG; the rest are
 * dropped on the fly, so a 3-hour source needs no disk or memory beyond the thumbnails themselves.
 *
 * All times are SOURCE seconds. Scanning a proxy, `setpts=PTS-STARTPTS` makes its first frame time 0; scanning the
 * source, `setpts=PTS-<info.startTime>/TB` does, the same origin the compositor uses. Results are cached in the analysis
 * store (kinds `shots` and `thumbs`).
 *
 * Limits: scdet finds hard cuts. Dissolves and fades change too slowly to score as one and are NOT detected, and a big
 * exposure or lighting step inside one shot may become a shot of its own. Two events less than 0.5 s apart (a flash or a
 * short insert) are compared across the burst: when the picture before and after is alike it was a flash and no cut is
 * recorded, otherwise the cut is at the last event. Cost: the decode dominates, so a proxy-less 4K source costs about
 * 15 ms of CPU per frame (roughly 12 minutes per hour of 60 fps footage), while the proxy scans at hundreds of times
 * real time; the shots and thumbnails need the same single pass.
 */
import { access, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaInfo, MediaRef, Shot } from "../../src/core/types.ts";

/** The media to scan: the fields of the import hook's media argument that matter here. */
export interface ScanMedia {
  id: string;
  /** Absolute path of the file aive decodes (normalized copy when there is one). */
  file: string;
  ref: MediaRef;
  projectDir: string;
  /** Absolute path of the preview proxy; preferred over `file` when present (faster to decode). */
  proxy?: string;
}

/** Scan settings. */
export interface ScanOptions {
  /** scdet score (0-100) from which a frame starts a new shot. */
  sceneThreshold: number;
  /** One grid thumbnail every 1/baseFps seconds. */
  baseFps: number;
  /** Thumbnail width in pixels (rounded down to an even number). */
  thumbWidth: number;
  /** Defaults to `ctx.signal`. */
  signal?: AbortSignal;
  /** ffmpeg decoder and filter threads (not part of the cache key); default: ffmpeg's own choice. */
  threads?: number;
}

/** One index thumbnail: a PNG file at source time `t` belonging to shot number `shot`. */
export interface ScanThumb {
  t: number;
  /** Absolute path of the PNG (`.aive/vision/<id>/thumbs/t-<ms>.png`). */
  path: string;
  shot: number;
}

/** What {@link scan} returns (fresh or from the cache). */
export interface ScanResult {
  shots: Shot[];
  thumbs: ScanThumb[];
}

/** Version of the scan algorithm, part of the cache parameters: bump it when results would change. */
const ALGORITHM = 2;
/** Shots shorter than this (seconds) are flashes and are merged into the previous shot. */
export const MIN_SHOT_SECONDS = 0.5;
/** Lowest scan rate (frames per second): 4 per second guarantees a frame 0.1-0.35 s into even a 0.5 s shot. */
const MIN_SCAN_FPS = 4;
/** A shot-start thumbnail is the first scan frame at or after `start + this`, so it shows the new shot, not the cut. */
const START_OFFSET = 0.1;
/** A shot-start thumbnail further than this after the start means the frame and event clocks disagree: none is made. */
const START_WINDOW = 0.6;
/** Seconds of recent frames kept, so scdet events (on a different pipe than the frames) can catch up. */
const EVENT_LAG = 2;
/** Frames before/after a burst of events are sampled this far from the first/last event. */
const BURST_MARGIN = 0.05;
/** Mean absolute pixel difference (0-255) below which the picture before and after a burst is "the same". */
const SAME_PICTURE = 10;
/** PNG encodes allowed in flight before the decoder is paused. */
const MAX_IN_FLIGHT = 32;

/** A scene change reported by scdet. */
export interface SceneEvent {
  t: number;
  score: number;
}

/** Parses an ffmpeg stderr line such as `[Parsed_scdet_3 @ 0x…] lavfi.scd.score: 38.228, lavfi.scd.time: 30.033333`. */
export function parseSceneLine(line: string): SceneEvent | undefined {
  const m = /lavfi\.scd\.score:\s*([\d.]+),\s*lavfi\.scd\.time:\s*([\d.]+)/.exec(line);
  return m ? { t: Number(m[2]), score: Number(m[1]) } : undefined;
}

/** Parses an ffmpeg `showinfo` stderr line into the emitted frame's index and its real presentation time. */
export function parseFrameLine(line: string): { n: number; t: number } | undefined {
  const m = /Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*(\d+)\s+pts:\s*-?\d+\s+pts_time:\s*(-?[\d.]+)/.exec(line);
  return m ? { n: Number(m[1]), t: Number(m[2]) } : undefined;
}

/** Mean absolute difference (0-255) of the RGB channels of two equally sized RGBA buffers. */
export function meanAbsDiff(a: Buffer, b: Buffer): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    sum += Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!);
    n += 3;
  }
  return n === 0 ? 0 : sum / n;
}

/**
 * Turns scene events into shots: the first shot starts at 0 (score 100), each later shot at its event, and the last ends
 * at `duration`. A shot shorter than {@link MIN_SHOT_SECONDS} is merged into the previous one (a first shot that short
 * absorbs the next boundary instead). Without pixel data a burst of close events therefore keeps its LAST event; {@link scan}
 * resolves bursts with pixels first and passes only the surviving events. `kept` lists, per shot, the index of the event
 * that started it (-1 for the first).
 */
export function buildShots(events: readonly SceneEvent[], duration: number): { shots: Shot[]; kept: number[] } {
  const starts: { t: number; score: number; ev: number }[] = [{ t: 0, score: 100, ev: -1 }];
  events.forEach((e, ev) => {
    if (e.t <= 0 || e.t >= duration) return;
    for (;;) {
      const last = starts[starts.length - 1]!;
      if (e.t - last.t >= MIN_SHOT_SECONDS) {
        starts.push({ t: e.t, score: e.score, ev });
        return;
      }
      if (starts.length === 1) return; // the first shot cannot merge backwards: it absorbs this boundary
      starts.pop(); // the short shot joins the previous one
    }
  });
  const tail = starts[starts.length - 1]!;
  if (starts.length > 1 && duration - tail.t < MIN_SHOT_SECONDS) starts.pop();
  const round = (n: number): number => Math.round(n * 1000) / 1000;
  const shots = starts.map((s, i): Shot => ({ n: i + 1, t0: round(s.t), t1: round(starts[i + 1]?.t ?? duration), score: round(s.score) }));
  return { shots, kept: starts.map((s) => s.ev) };
}

/** Smallest even integer pair (width, height) for thumbnails of a source with the given display size. */
function thumbSize(width: number, height: number, thumbWidth: number): { w: number; h: number } {
  const w = Math.max(2, Math.floor(thumbWidth / 2) * 2);
  return { w, h: Math.max(2, Math.round((w * height) / width / 2) * 2) };
}

/** `t-<ms>.png`: the file name of the thumbnail at time `t`. */
function thumbName(t: number): string {
  return `t-${Math.round(t * 1000)}.png`;
}

/** The media's probed info (import always stores it; a bare ref is probed here). */
async function infoOf(ctx: PluginContext, media: ScanMedia): Promise<MediaInfo> {
  const info = media.ref.info ?? (await ctx.aive.media.probe(media.file));
  if (!info.hasVideo || info.width === undefined || info.height === undefined) {
    throw ctx.aive.error("SCAN_NO_VIDEO", `${media.id} has no video stream to scan.`, "Only media with picture is indexed; the transcript still works for audio.");
  }
  return info;
}

async function allExist(files: string[]): Promise<boolean> {
  try {
    await Promise.all(files.map((f) => access(f)));
    return true;
  } catch {
    return false;
  }
}

/** Removes a file or folder; on Windows antivirus or indexers may hold it briefly, hence the retries. */
function removeAll(target: string): Promise<void> {
  return rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** Renames, retrying a few times when Windows reports the folder busy (EPERM/EBUSY/EACCES). */
async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

/** A thumbnail as stored in the cache: path relative to the media's analysis folder. */
interface StoredThumb {
  t: number;
  file: string;
  shot: number;
}

/** A raw scdet event plus what the burst check decided for it. */
interface TrackedEvent extends SceneEvent {
  /** True for the event that starts a shot (the last of a burst, unless the burst was a flash). */
  keep?: boolean;
  /** File name of its shot-start thumbnail. */
  name?: string;
}

/**
 * Scans one media file (see the module comment). Cached: the same parameters and media return instantly; changed
 * parameters recompute. Nothing is cached when the scan fails or is cancelled.
 * @throws AiveError SCAN_NO_VIDEO, SCAN_BAD_OPTIONS, FFMPEG_FAILED / FFMPEG_ABORTED, SCAN_ABORTED.
 */
export async function scan(ctx: PluginContext, media: ScanMedia, opts: ScanOptions): Promise<ScanResult> {
  const { aive } = ctx;
  const signal = opts.signal ?? ctx.signal;
  if (!(opts.baseFps > 0) || !(opts.thumbWidth >= 2) || !(opts.sceneThreshold >= 0)) {
    throw aive.error("SCAN_BAD_OPTIONS", "Scan settings must be positive numbers.", "Check vision.baseFps, vision.sceneThreshold and vision.cellWidth with `aive settings`.", { ...opts, signal: undefined });
  }
  const info = await infoOf(ctx, media);
  const input = media.proxy ?? media.file;
  const source = media.proxy === undefined ? "source" : "proxy";
  // Shots depend only on the threshold and what was decoded; thumbnails also on the grid rate and width.
  const shotsKey = { fingerprint: info.fingerprint, params: { v: ALGORITHM, sceneThreshold: opts.sceneThreshold, source } };
  const thumbsKey = { fingerprint: info.fingerprint, params: { v: ALGORITHM, sceneThreshold: opts.sceneThreshold, baseFps: opts.baseFps, thumbWidth: opts.thumbWidth, source } };
  const dir = aive.analysis.analysisDir(media.projectDir, media.id);
  const thumbsDir = path.join(dir, "thumbs");

  // Cache hit: both kinds present for these parameters and every thumbnail file still there.
  const cachedShots = await aive.analysis.readAnalysis<Shot[]>(media.projectDir, media.id, "shots", shotsKey);
  const cachedThumbs = await aive.analysis.readAnalysis<StoredThumb[]>(media.projectDir, media.id, "thumbs", thumbsKey);
  if (cachedShots !== null && cachedThumbs !== null) {
    const thumbs = cachedThumbs.map((s) => ({ t: s.t, path: path.join(dir, s.file), shot: s.shot }));
    if (await allExist(thumbs.map((x) => x.path))) return { shots: cachedShots, thumbs };
  }

  const { w, h } = thumbSize(info.width!, info.height!, opts.thumbWidth);
  const scanFps = Math.max(MIN_SCAN_FPS, opts.baseFps);
  const frameBytes = w * h * 4;
  const duration = info.duration;
  const label = `scan ${media.id}`;
  // Staging folders of earlier runs that died are removed; ours has a unique name.
  const leftovers = await readdir(dir).catch(() => [] as string[]);
  for (const name of leftovers) if (name.startsWith("thumbs.partial")) await removeAll(path.join(dir, name));
  const staging = path.join(dir, `thumbs.partial-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  await mkdir(staging, { recursive: true });
  const writes: Promise<void>[] = [];

  try {
    // --- streaming state ---------------------------------------------------------------------------------------
    const events: TrackedEvent[] = [];
    const ring: { t: number; buf: Buffer }[] = [];
    const written = new Map<string, number>(); // file name -> t
    const gridNames = new Set<string>();
    let failure: unknown;
    let settled = 0; // events[0..settled) have been resolved
    let gridK = 0;
    let gridIndex = 0;
    let inFlight = 0;
    let waiting: (() => void)[] = [];

    const save = (t: number, buf: Buffer): string => {
      const name = thumbName(t);
      if (!written.has(name)) {
        written.set(name, t);
        inFlight++;
        writes.push(
          aive.frames.encodePng(buf, w, h)
            .then((png) => writeFile(path.join(staging, name), png))
            .catch((err: unknown) => void (failure ??= err))
            .then(() => {
              inFlight--;
              if (inFlight <= MAX_IN_FLIGHT) {
                const release = waiting;
                waiting = [];
                for (const r of release) r();
              }
            }),
        );
      }
      return name;
    };

    /**
     * Resolves every burst of events (gaps under 0.5 s) that ended before `upTo`: a lone event is a cut; a burst is a flash
     * (no cut) when the frame before it looks like the frame after it, else a cut at its last event. Each cut gets its
     * shot-start thumbnail: the first ring frame in [event + 0.1, event + 0.6).
     */
    const settle = (upTo: number): void => {
      while (settled < events.length) {
        const i0 = settled;
        let j = i0;
        while (j + 1 < events.length && events[j + 1]!.t - events[j]!.t < MIN_SHOT_SECONDS) j++;
        const first = events[i0]!;
        const last = events[j]!;
        if (last.t + MIN_SHOT_SECONDS > upTo) break;
        settled = j + 1;
        if (j > i0) {
          const before = [...ring].reverse().find((r) => r.t <= first.t - BURST_MARGIN);
          const after = ring.find((r) => r.t >= last.t + BURST_MARGIN);
          if (before !== undefined && after !== undefined && meanAbsDiff(before.buf, after.buf) < SAME_PICTURE) continue; // a flash: no cut
        }
        last.keep = true;
        const f = ring.find((r) => r.t >= last.t + START_OFFSET);
        if (f !== undefined && f.t < last.t + START_WINDOW) last.name = save(f.t, f.buf);
        else aive.log(`scan ${media.id}: no frame for the shot starting at ${last.t.toFixed(2)} s, it gets no start thumbnail.`);
      }
    };
    // Frames are picked by `select` (the first frame at or after each 1/scanFps slot), so each keeps its real presentation
    // time; `showinfo` reports it on stderr, a different pipe than the pixels. A frame waits in `queue` until its time is known.
    let frameIndex = 0;
    const framePts = new Map<number, number>();
    const queue: { i: number; buf: Buffer }[] = [];
    const processFrame = (i: number, buf: Buffer, t: number): void => {
      ring.push({ t, buf });
      if (i === gridIndex) {
        gridNames.add(save(t, buf));
        gridK++;
        gridIndex = Math.round((gridK * scanFps) / opts.baseFps);
      }
      settle(t - EVENT_LAG);
      while (ring.length > 0 && ring[0]!.t < t - EVENT_LAG - 2) ring.shift();
    };
    /** Processes queued frames whose time is known (all of them at the end, falling back to the slot time). */
    const pump = (final = false): void => {
      for (let q = queue[0]; q !== undefined; q = queue[0]) {
        const t = framePts.get(q.i) ?? (final ? q.i / scanFps : undefined);
        if (t === undefined) return;
        queue.shift();
        framePts.delete(q.i);
        processFrame(q.i, q.buf, t);
      }
    };
    const onFrame = (buf: Buffer): void => {
      queue.push({ i: frameIndex++, buf });
      pump();
    };

    let cur = Buffer.allocUnsafe(frameBytes);
    let fill = 0;
    /** Assembles frames from chunks; returns a Promise (pausing ffmpeg) while too many PNG encodes are in flight. */
    const onChunk = (chunk: Buffer): Promise<void> | undefined => {
      for (let off = 0; off < chunk.length; ) {
        const n = Math.min(chunk.length - off, frameBytes - fill);
        chunk.copy(cur, fill, off, off + n);
        fill += n;
        off += n;
        if (fill === frameBytes) {
          onFrame(cur);
          cur = Buffer.allocUnsafe(frameBytes);
          fill = 0;
        }
      }
      return inFlight > MAX_IN_FLIGHT ? new Promise<void>((resolve) => waiting.push(resolve)) : undefined;
    };

    // --- the one decode pass -------------------------------------------------------------------------------------
    const videoMap = media.proxy === undefined && media.ref.normalized === undefined && info.videoStream !== undefined ? `0:${info.videoStream}` : "0:v:0";
    // The source's first frame is at info.startTime in container time (`-copyts` keeps that clock; without it ffmpeg shifts
    // everything by the container's start, which can differ from the video stream's). A proxy was re-encoded, so its first
    // frame is the origin.
    const absolute = media.proxy === undefined && info.startTime !== undefined;
    const origin = absolute ? `PTS-${info.startTime}/TB` : "PTS-STARTPTS";
    // Decode the source's colours like the compositor does (the matrix import chose); a proxy carries its own tags.
    const matrix = media.proxy === undefined && info.colorMatrix !== undefined ? `:in_color_matrix=${info.colorMatrix}` : "";
    const graph = `setpts=${origin},scale=${w}:${h}:flags=area${matrix},setsar=1,format=rgba,scdet=threshold=${opts.sceneThreshold}:sc_pass=0,select='gte(t,selected_n/${scanFps})',showinfo`;
    aive.progress(label, 0);
    const threads = opts.threads !== undefined && opts.threads >= 1 ? ["-threads", String(opts.threads), "-filter_threads", String(opts.threads)] : [];
    await aive.ffmpeg.run([...threads, ...(absolute ? ["-copyts"] : []), "-i", input, "-map", videoMap, "-an", "-sn", "-dn", "-vf", graph, "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], {
      ...(signal === undefined ? {} : { signal }),
      onStdoutChunk: onChunk,
      onStderrLine: (line) => {
        const e = parseSceneLine(line);
        if (e !== undefined && (events.length === 0 || e.t > events[events.length - 1]!.t + 1e-6)) events.push(e);
        const f = parseFrameLine(line);
        if (f !== undefined) {
          framePts.set(f.n, f.t);
          pump();
        }
      },
      onProgress: (s) => aive.progress(label, duration > 0 ? Math.min(0.99, s / duration) : 0),
    });
    if (frameIndex === 0) throw aive.error("SCAN_NO_FRAMES", `ffmpeg decoded no video frames from ${input}.`, "The file may be damaged; re-import it.", { input });
    pump(true);
    settle(Infinity);
    await Promise.all(writes);
    if (failure !== undefined) throw failure;
    if (signal?.aborted) throw aive.error("SCAN_ABORTED", `Scan of ${media.id} was cancelled.`, "Run the command again; nothing was cached.");

    // --- shots and thumbnails --------------------------------------------------------------------------------------
    const cuts = events.filter((e) => e.keep === true);
    const { shots, kept } = buildShots(cuts, duration);
    const shotAt = (t: number): number => (shots.find((s) => t >= s.t0 - 0.0005 && t < s.t1 - 0.0005) ?? shots[shots.length - 1]!).n;
    const needed = new Set<string>(gridNames);
    for (const ev of kept) {
      const name = ev >= 0 ? cuts[ev]!.name : undefined;
      if (name !== undefined) needed.add(name);
    }
    for (const name of written.keys()) if (!needed.has(name)) await removeAll(path.join(staging, name));
    const thumbs = [...needed]
      .map((name): ScanThumb => ({ t: written.get(name)!, path: path.join(thumbsDir, name), shot: shotAt(written.get(name)!) }))
      .sort((a, b) => a.t - b.t);

    // Swap the finished folder in, then cache: thumbs first, shots last (a hit needs both; shots are keyed without the
    // thumbnail settings). The old thumbs entry goes first so it never points at a folder that is being replaced.
    await aive.analysis.deleteAnalysis(media.projectDir, media.id, "thumbs");
    await removeAll(thumbsDir);
    await renameRetry(staging, thumbsDir);
    const producer = "vision-transcript";
    await aive.analysis.writeAnalysis(media.projectDir, media.id, "thumbs", thumbs.map((x): StoredThumb => ({ t: x.t, file: `thumbs/${path.basename(x.path)}`, shot: x.shot })), { ...thumbsKey, producer });
    // A valid shots entry is left alone (same parameters give the same shots), so changing only thumbnail settings never rewrites it.
    if (cachedShots === null) await aive.analysis.writeAnalysis(media.projectDir, media.id, "shots", shots, { ...shotsKey, producer });
    aive.progress(label, 1);
    return { shots, thumbs };
  } finally {
    await Promise.allSettled(writes); // a write still running would make the removal fail (ENOTEMPTY) and hide the real error
    await removeAll(staging);
  }
}
