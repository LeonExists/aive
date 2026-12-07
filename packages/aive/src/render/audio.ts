/**
 * Audio mixing (SPEC.md §3.3, Phase 1: per-clip volume, mute, mixing). Audio is cut along the same
 * segment boundaries as video and cached per segment as raw 48 kHz stereo float PCM, then all segments
 * are encoded to AAC in one pass. Per segment, one ffmpeg reads every audible clip piece with its own
 * seek (`-copyts -seek_timestamp 1`, so container times are kept and source time t of a media is
 * container time `startTime + t`, the video stream's origin), resamples it to 48 kHz (timestamp gaps in
 * the source stay silent), cuts it on the 48 kHz grid, places it at its frame-snapped start, fades its
 * clip edges over 4 ms, and sums all pieces without normalisation.
 *
 * The per-segment PCM (384 KB per second) only lives until the render finishes: render.ts deletes it
 * once the AAC track is cached. An interrupted render still resumes from it; a later edit mixes the
 * audio again, which is fast.
 *
 * Why per segment with per-piece seeks: a 3-hour source cut into hundreds of clips costs one short
 * seek-and-decode per piece, memory stays bounded (no split branches buffering audio that is needed
 * later), ffmpeg never opens hundreds of inputs at once, and audio resumes like video.
 * Sample positions come from frames only (`sampleAt`), so cuts in sound land exactly on cuts in picture
 * and neighbouring segments abut without a gap or overlap.
 */
import { createReadStream } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { AiveError } from "../core/errors.ts";
import { canonicalFps, clipFrames, resolveClips } from "../core/timeline.ts";
import type { Project } from "../core/types.ts";
import { runFfmpeg } from "../engine/ffmpeg.ts";
import { RM_OPTS, tempPath } from "./cache.ts";
import type { MediaLookup } from "./media.ts";
import type { FrameRange } from "./segments.ts";

/** Output sample rate. */
export const SAMPLE_RATE = 48000;
/** Output channels (stereo). */
export const CHANNELS = 2;
/** Bytes per sample frame of the cached PCM (two float32 channels). */
export const BYTES_PER_SAMPLE = 4 * CHANNELS;
/** Fade length at each clip edge, in samples (4 ms). */
export const FADE_SAMPLES = Math.round(0.004 * SAMPLE_RATE);
/** AAC bitrate of the final audio. */
const AAC_BITRATE = "192k";
/** Most clip pieces one ffmpeg mixes at once. */
export const MAX_INPUTS = 32;
/** Longest ffmpeg command line built for one mix (Windows allows 32 767 characters). */
export const MAX_COMMAND_CHARS = 28_000;
/** Seek this far before a piece so the decoder has warmed up (AAC overlap) when the piece starts. */
const SEEK_PREROLL = 1;
/** Resampling starts this many output samples (10 ms) before the piece, so the resampler has history at its first sample. */
const RESAMPLE_GUARD = 480;
/**
 * Timestamp gaps or overlaps above this (seconds) are real (a dropout in the source) and are kept as
 * silence / dropped samples; below it they are clock rounding (Matroska's 1 ms ticks) and ignored.
 */
const GAP_TOLERANCE = 0.002;

/** Sample index (at 48 kHz, from timeline time 0) where output frame `frame` starts: exact integer maths. */
export function sampleAt(frame: number, fps: number): number {
  const { num, den } = canonicalFps(fps);
  const n = frame * SAMPLE_RATE * den; // < 2^53 for any real timeline
  return Math.floor((2 * n + num) / (2 * num)); // round half up
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** One clip's share of one segment. Positions are 48 kHz samples. */
export interface AudioPiece {
  clipId: string;
  file: string;
  /** Media identity (fingerprint, size, mtime) for the cache key. */
  identity: string;
  /** Sample rate of the source's audio stream, when known. */
  sampleRate: number | undefined;
  /** Channels of the source (mono is spread to both sides at full level). */
  channels: number;
  /**
   * Container time of the piece's first sample, in 48 kHz samples from container time 0. Computed as
   * `round((startTime + srcIn) · 48000)` plus the piece's sample offset in its clip, so every sample of
   * a clip maps to the same source instant however the clip is cut into segments.
   */
  shift: number;
  /** Where the piece starts in the segment, and its length. */
  at: number;
  length: number;
  /** The piece starts / ends at an edge of its clip: fade there. */
  fadeIn: boolean;
  fadeOut: boolean;
  volume: number;
}

/** The audible pieces of the clips inside `range` (video-track clips with audio unless muted, audio-track clips). */
export async function planAudio(project: Project, range: FrameRange, media: MediaLookup): Promise<AudioPiece[]> {
  const { fps } = project.output;
  const base = sampleAt(range.first, fps);
  const pieces: AudioPiece[] = [];
  for (const rc of resolveClips(project)) {
    if (rc.muted) continue;
    const volume = rc.clip.volume ?? 1;
    if (!(volume > 0)) continue;
    const cf = clipFrames(rc, fps);
    const a = Math.max(cf.first, range.first);
    const b = Math.min(cf.end, range.end);
    if (a >= b) continue;
    const facts = await media(rc.mediaId, rc.clip.id);
    if (!facts.info.hasAudio) continue;
    const at = sampleAt(a, fps) - base;
    const length = sampleAt(b, fps) - base - at;
    if (length <= 0) continue;
    const origin = Math.round(((facts.info.startTime ?? 0) + rc.srcIn) * SAMPLE_RATE);
    pieces.push({
      clipId: rc.clip.id, file: facts.file, identity: facts.identity, sampleRate: facts.info.sampleRate, channels: facts.info.channels ?? 2,
      shift: origin + sampleAt(a, fps) - sampleAt(cf.first, fps), at, length, fadeIn: a === cf.first, fadeOut: b === cf.end, volume,
    });
  }
  return pieces;
}

/** Number of samples of a segment. */
export function segmentSamples(range: FrameRange, fps: number): number {
  return sampleAt(range.end, fps) - sampleAt(range.first, fps);
}

/** Content key input of an audio segment: its length and every piece (media identity, timing, placement, gain, fades). */
export function audioKeyInput(base: { version: string; ffmpeg: string }, samples: number, pieces: AudioPiece[]): unknown {
  return {
    ...base, kind: "audio", rate: SAMPLE_RATE, channels: CHANNELS, fade: FADE_SAMPLES, gap: GAP_TOLERANCE, samples,
    pieces: pieces.map((p) => ({ media: p.identity, sr: p.sampleRate ?? null, ch: p.channels, shift: p.shift, at: p.at, n: p.length, fi: p.fadeIn, fo: p.fadeOut, vol: p.volume })),
  };
}

/** Seconds with microsecond precision for ffmpeg options. */
const secs = (t: number): string => t.toFixed(6);

/**
 * ffmpeg arguments that mix `pieces` into `samples` samples of raw float PCM written to `outFile`.
 * Per piece: seek a second early, start at a point on the grid shared by the source rate and 48 kHz
 * (10 ms before the piece), resample to 48 kHz keeping real timestamp gaps as silence, then cut the
 * piece on the 48 kHz grid, so cuts and segment joins never shift the waveform by a fraction of a sample.
 */
export function audioSegmentArgs(pieces: AudioPiece[], samples: number, outFile: string): string[] {
  const inputs: string[] = [];
  const chains: string[] = [];
  pieces.forEach((p, i) => {
    const step = p.sampleRate ? SAMPLE_RATE / gcd(p.sampleRate, SAMPLE_RATE) : 1; // 48 kHz samples between common grid points
    const t0 = Math.floor((p.shift - RESAMPLE_GUARD) / step) * step;
    const seek = t0 / SAMPLE_RATE - SEEK_PREROLL;
    inputs.push("-seek_timestamp", "1", "-noaccurate_seek", ...(seek > 0 ? ["-ss", secs(seek)] : []), "-i", p.file);
    const fade = Math.min(FADE_SAMPLES, Math.floor(p.length / 2));
    // t0 in source samples: the decoder's time base is 1/sampleRate, and swresample reads first_pts in input samples too
    const t0In = Math.round((t0 * (p.sampleRate ?? SAMPLE_RATE)) / SAMPLE_RATE);
    const filters = [
      p.sampleRate ? `atrim=start_pts=${t0In}` : `atrim=start=${secs(t0 / SAMPLE_RATE)}`,
      ...(p.channels === 1 ? ["pan=stereo|c0=c0|c1=c0"] : []),
      `aresample=${SAMPLE_RATE}:min_comp=${GAP_TOLERANCE}:min_hard_comp=${GAP_TOLERANCE}:first_pts=${t0In}`,
      "aformat=sample_fmts=flt:channel_layouts=stereo",
      `atrim=start_pts=${p.shift}:end_pts=${p.shift + p.length}`, "asetpts=PTS-STARTPTS",
      `apad=whole_len=${p.length}`, `atrim=end_sample=${p.length}`,
      ...(p.fadeIn && fade > 0 ? [`afade=t=in:ss=0:ns=${fade}`] : []),
      ...(p.fadeOut && fade > 0 ? [`afade=t=out:ss=${p.length - fade}:ns=${fade}`] : []),
      ...(p.volume !== 1 ? [`volume=${p.volume}:precision=float`] : []),
      ...(p.at > 0 ? [`adelay=delays=${p.at}S:all=1`] : []),
    ];
    chains.push(`[${i}:a:0]${filters.join(",")}[p${i}]`);
  });
  const labels = pieces.map((_, i) => `[p${i}]`).join("");
  const mix = pieces.length > 1 ? `${labels}amix=inputs=${pieces.length}:normalize=0:duration=longest:dropout_transition=0,` : `${labels}anull,`;
  chains.push(`${mix}apad=whole_len=${samples},atrim=end_sample=${samples}[out]`);
  return [
    "-loglevel", "error", "-nostats", "-copyts", ...inputs,
    "-filter_complex", chains.join(";"), "-map", "[out]", "-c:a", "pcm_f32le", "-f", "f32le", "-y", outFile,
  ];
}

/** Length of a command line as Windows would see it (each argument quoted, separated by a space), plus the binary. */
const commandChars = (args: string[]): number => 300 + args.reduce((n, a) => n + a.length + 3, 0);

/** Splits pieces into groups that one ffmpeg each can mix: at most {@link MAX_INPUTS} and {@link MAX_COMMAND_CHARS}. */
export function groupPieces(pieces: AudioPiece[], samples: number, outFile: string): AudioPiece[][] {
  const groups: AudioPiece[][] = [];
  let cur: AudioPiece[] = [];
  for (const p of pieces) {
    const next = [...cur, p];
    if (cur.length > 0 && (next.length > MAX_INPUTS || commandChars(audioSegmentArgs(next, samples, outFile)) > MAX_COMMAND_CHARS)) {
      groups.push(cur);
      cur = [p];
    } else cur = next;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

/**
 * Mixes one audio segment into `outFile` (raw float PCM). Pieces that do not fit one ffmpeg command
 * (see {@link groupPieces}) are mixed in groups whose results are summed here.
 * @throws runFfmpeg's errors.
 */
export async function renderAudioSegment(pieces: AudioPiece[], samples: number, outFile: string, signal?: AbortSignal): Promise<void> {
  const groups = groupPieces(pieces, samples, tempPath(outFile));
  if (groups.length <= 1) {
    await runFfmpeg(audioSegmentArgs(pieces, samples, outFile), { signal });
    return;
  }
  const parts: string[] = [];
  try {
    const sum = new Float32Array(samples * CHANNELS);
    for (const group of groups) {
      const part = tempPath(outFile);
      parts.push(part);
      await runFfmpeg(audioSegmentArgs(group, samples, part), { signal });
      const file = await readFile(part);
      const data = file.byteOffset % 4 === 0 ? file : Buffer.from(file); // Float32Array needs 4-byte alignment
      const pcm = new Float32Array(data.buffer, data.byteOffset, Math.min(sum.length, Math.floor(data.length / 4)));
      for (let k = 0; k < pcm.length; k++) sum[k]! += pcm[k]!;
    }
    await writeFile(outFile, new Uint8Array(sum.buffer));
  } finally {
    await Promise.all(parts.map((g) => rm(g, RM_OPTS)));
  }
}

/** One part of the final audio: cached PCM, or silence when nothing is audible. */
export type AudioPart = { file: string; samples: number } | { silence: number };

/** Raw PCM of all parts in order: file contents, and zeros for silence. */
async function* pcm(parts: AudioPart[]): AsyncGenerator<Buffer, void, undefined> {
  const zeros = Buffer.alloc(SAMPLE_RATE * BYTES_PER_SAMPLE); // one second
  for (const part of parts) {
    if ("silence" in part) {
      for (let left = part.silence * BYTES_PER_SAMPLE; left > 0; left -= zeros.length) yield left >= zeros.length ? zeros : zeros.subarray(0, left);
      continue;
    }
    let read = 0;
    try {
      for await (const chunk of createReadStream(part.file, { highWaterMark: 1 << 20 })) {
        read += (chunk as Buffer).length;
        yield chunk as Buffer;
      }
    } catch (err) {
      throw new AiveError("AUDIO_CACHE_UNREADABLE", `Cached audio ${part.file} cannot be read: ${(err as Error).message}`,
        "Render again: the audio is mixed anew.", { file: part.file, code: (err as NodeJS.ErrnoException).code });
    }
    if (read !== part.samples * BYTES_PER_SAMPLE) {
      throw new AiveError("AUDIO_CACHE_UNREADABLE", `Cached audio ${part.file} has ${read} bytes instead of ${part.samples * BYTES_PER_SAMPLE}.`,
        "Render again: the audio is mixed anew.", { file: part.file });
    }
  }
}

/**
 * Encodes the parts, in order, to one AAC track (48 kHz stereo, 192 kb/s) in an MP4 file `outFile`.
 * A part that cannot be read stops ffmpeg and rejects with AUDIO_CACHE_UNREADABLE (details.file).
 */
export async function encodeAac(parts: AudioPart[], outFile: string, signal?: AbortSignal): Promise<void> {
  const ctl = new AbortController();
  const onAbort = (): void => ctl.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) ctl.abort();
  let sourceError: unknown;
  const source = Readable.from(pcm(parts), { objectMode: false, highWaterMark: 1 << 20 });
  source.on("error", (err) => {
    sourceError ??= err;
    ctl.abort(); // ffmpeg would otherwise wait for the rest of its input forever
  });
  try {
    await runFfmpeg([
      "-loglevel", "error", "-nostats",
      "-f", "f32le", "-ar", String(SAMPLE_RATE), "-ac", String(CHANNELS), "-i", "pipe:0",
      "-c:a", "aac", "-b:a", AAC_BITRATE, "-ar", String(SAMPLE_RATE), "-ac", String(CHANNELS), "-f", "mp4", "-y", outFile,
    ], { stdin: source, signal: ctl.signal });
    if (sourceError) throw sourceError;
  } catch (err) {
    throw sourceError ?? err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!source.closed) {
      source.destroy();
      await new Promise<void>((resolve) => source.once("close", () => resolve()));
    }
  }
}
