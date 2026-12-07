import { stat } from "node:fs/promises";
import { AiveError, isAiveError } from "../core/errors.ts";
import type { MediaInfo } from "../core/types.ts";
import { fingerprint } from "./fingerprint.ts";
import { runFfprobeJson } from "./ffmpeg.ts";

interface FfprobeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  duration?: string;
  sample_rate?: string;
  channels?: number;
  start_time?: string;
  sample_aspect_ratio?: string;
  pix_fmt?: string;
  color_space?: string;
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number }>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string; start_time?: string };
}

/** ffprobe "video" codecs that really are text files. */
const TEXT_ART_CODECS: ReadonlySet<string> = new Set(["ansi", "bintext", "xbin", "idf"]);

/** Parses an ffprobe rational such as `30000/1001`; undefined for `0/0` or garbage. */
function parseRate(rate: string | undefined): number | undefined {
  if (!rate) return undefined;
  const [n, d] = rate.split("/").map(Number);
  if (n === undefined || !Number.isFinite(n) || n <= 0) return undefined;
  const value = n / (d === undefined || d === 0 ? 1 : d);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Display rotation in degrees, normalised to 0/90/180/270 and measured counter-clockwise
 * like ffprobe's display matrix. The legacy `rotate` tag (clockwise) is converted.
 */
function readRotation(video: FfprobeStream): number {
  const matrix = video.side_data_list?.find((s) => typeof s.rotation === "number")?.rotation;
  const raw = matrix ?? (video.tags?.["rotate"] !== undefined ? -Number(video.tags["rotate"]) : 0);
  if (!Number.isFinite(raw)) return 0;
  return ((Math.round(raw / 90) * 90) % 360 + 360) % 360;
}

/** Demuxer names ffprobe reports for still images (`image2`, `png_pipe`, `jpeg_pipe`, …). */
function isStillImageFormat(formatName: string | undefined): boolean {
  return formatName !== undefined && formatName.split(",").some((n) => n === "image2" || n.endsWith("_pipe"));
}

/** Parses an ffprobe `num:den` aspect ratio; undefined for 1:1, 0:1, N/A and garbage. */
function parseSar(sar: string | undefined): { num: number; den: number } | undefined {
  const m = /^(\d+):(\d+)$/.exec(sar ?? "");
  if (!m) return undefined;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (num <= 0 || den <= 0 || num === den) return undefined;
  return { num, den };
}

/** Parses an ffprobe time string such as `0.500000`; undefined when missing or not finite. */
function parseSeconds(s: string | undefined): number | undefined {
  if (s === undefined || s === "N/A") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * True when ffmpeg's pixel format carries alpha (yuva*, rgba*, bgra*, argb, abgr, ya*, gbrap*, ayuv*, vuya…).
 * pal8 counts as alpha too: its palette may hold transparent entries.
 */
export function pixFmtHasAlpha(pixFmt: string): boolean {
  return /^(yuva|rgba|bgra|argb|abgr|ya\d|gbrap|ayuv|vuya|uyva)/.test(pixFmt) || pixFmt === "pal8";
}

/**
 * YUV→RGB matrix to decode with, from ffprobe's `color_space`: bt709 → "bt709",
 * smpte170m/bt470bg → "bt601", bt2020nc/bt2020c → "bt2020". Untagged (or other) sources use the
 * HD/SD convention: "bt709" when the coded height is at least 720, else "bt601".
 */
export function colorMatrixFor(colorSpace: string | undefined, codedHeight: number | undefined): string {
  switch (colorSpace) {
    case "bt709":
      return "bt709";
    case "smpte170m":
    case "bt470bg":
      return "bt601";
    case "bt2020nc":
    case "bt2020c":
      return "bt2020";
    default:
      return (codedHeight ?? 0) >= 720 ? "bt709" : "bt601";
  }
}

/** Result of {@link probeStreams}. */
export interface ProbeResult {
  info: MediaInfo;
  /** ffprobe stream index of the video stream the info describes (cover art is skipped). */
  videoStreamIndex?: number;
  /** Nominal (`r_frame_rate`) frame rate of that video stream. */
  nominalFps?: number;
  /** ffprobe container name list, e.g. `mov,mp4,m4a,3gp,3g2,mj2`, `mpegts`. */
  formatName?: string;
  /** Nominal frame rate of the video stream as ffprobe's rational, e.g. `30000/1001`. */
  nominalRate?: string;
  /**
   * Why aive cannot decode the video directly and import must normalise it (empty: clean).
   * See {@link uncleanReasons}.
   */
  unclean: string[];
}

/** Container families aive decodes directly; anything else is remuxed or re-encoded on import. */
const CLEAN_CONTAINERS: ReadonlySet<string> = new Set(["mov", "mp4", "m4v", "matroska", "webm"]);

/** Video packets read by the timestamp checks. */
interface FfprobePackets {
  packets?: Array<{ pts?: number; duration?: number }>;
  streams?: Array<{ time_base?: string }>;
}

/** Reads packet pts/duration (stream time-base units) of stream `index` for an ffprobe `-read_intervals` spec. */
async function readPackets(file: string, index: number, interval: string): Promise<{ packets: Array<{ pts?: number; duration?: number }>; tb: number } | undefined> {
  try {
    const out = (await runFfprobeJson(["-select_streams", String(index), "-read_intervals", interval,
      "-show_entries", "packet=pts,duration:stream=time_base", file])) as FfprobePackets;
    const [n, d] = (out.streams?.[0]?.time_base ?? "").split("/").map(Number);
    if (!n || !d) return undefined;
    return { packets: out.packets ?? [], tb: n / d };
  } catch {
    return undefined;
  }
}

/**
 * True when presentation timestamps (stream ticks, any order) are not evenly spaced: after sorting,
 * more than 2 % of the deltas (and at least 2) differ from the median delta by more than
 * max(1.5 ticks, 10 % of the median). Catches VFR that `avg_frame_rate`/`r_frame_rate` hide
 * (e.g. dropped capture frames with original timestamps kept).
 */
export function ptsAreUneven(pts: number[]): boolean {
  if (pts.length < 4) return false;
  const sorted = pts.toSorted((a, b) => a - b);
  const deltas: number[] = [];
  for (let i = 1; i < sorted.length; i++) deltas.push(sorted[i]! - sorted[i - 1]!);
  const median = deltas.toSorted((a, b) => a - b)[deltas.length >> 1]!;
  const limit = Math.max(1.5, 0.1 * median);
  const odd = deltas.filter((d) => Math.abs(d - median) > limit).length;
  return odd >= 2 && odd > 0.02 * deltas.length;
}

/**
 * Reasons a video stream is not "clean" (aive only decodes clean sources directly; import
 * normalises the others): variable frame rate; a container other than mp4/mov/m4v/mkv/webm;
 * a missing or negative stream start time; packets without timestamps in the first 20 s; or a
 * video presentation interval that disagrees with the container duration by more than 1 s.
 */
export function uncleanReasons(r: { vfr: boolean; formatName?: string; startTime?: number; ptsMissing: boolean; videoDuration?: number; formatDuration?: number }): string[] {
  const why: string[] = [];
  if (r.vfr) why.push("variable frame rate");
  if (!(r.formatName ?? "").split(",").some((n) => CLEAN_CONTAINERS.has(n))) why.push(`container ${r.formatName ?? "unknown"} does not seek exactly`);
  if (r.startTime === undefined) why.push("video start time unknown");
  else if (r.startTime < 0) why.push("negative video timestamps");
  if (r.ptsMissing) why.push("packets without timestamps");
  if (r.videoDuration !== undefined && r.formatDuration !== undefined && Math.abs(r.videoDuration - r.formatDuration) > 1) {
    why.push(`video lasts ${r.videoDuration.toFixed(3)} s but the file ${r.formatDuration.toFixed(3)} s`);
  }
  return why;
}

/**
 * Like {@link probe}, but also returns the chosen video stream index and the nominal frame rate.
 * `opts.fingerprint` skips recomputing a fingerprint the caller already has.
 */
export async function probeStreams(file: string, opts: { fingerprint?: string } = {}): Promise<ProbeResult> {
  try {
    await stat(file);
  } catch {
    throw new AiveError("MEDIA_NOT_FOUND", `Media file not found: ${file}`, "Check the path, or import the file again.", { file });
  }
  let out: FfprobeOutput;
  try {
    out = (await runFfprobeJson(["-show_format", "-show_streams", file])) as FfprobeOutput;
  } catch (err) {
    if (isAiveError(err) && err.code === "FFPROBE_FAILED") {
      throw new AiveError("MEDIA_UNREADABLE", `Cannot read ${file} as a media file.`,
        "Check that it is a video or audio file and not damaged.", { file, ...err.details });
    }
    throw err;
  }
  const streams = out.streams ?? [];
  // Cover art in audio files shows up as a video stream; it is not video.
  // ffmpeg decodes plain text files as "ASCII art" video; those are not media either.
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic && !TEXT_ART_CODECS.has(s.codec_name ?? ""));
  const audio = streams.find((s) => s.codec_type === "audio");
  if (!video && !audio) {
    throw new AiveError("MEDIA_UNREADABLE", `${file} contains no video or audio stream.`,
      "Import a video or audio file.", { file });
  }

  const streamDurations = streams.map((s) => Number(s.duration)).filter((d) => Number.isFinite(d) && d > 0);
  const formatDuration = Number(out.format?.duration);
  const duration = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : Math.max(0, ...streamDurations);

  if (video && (isStillImageFormat(out.format?.format_name) || duration <= 0)) {
    throw new AiveError("MEDIA_UNSUPPORTED", `${file} is a still image or has no duration; only video and audio files can be imported.`,
      "Image support arrives with the media-elements plugin. For now, import a video or audio file.", { file });
  }

  const info: MediaInfo = {
    duration,
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
    fingerprint: opts.fingerprint ?? (await fingerprint(file)),
  };
  const result: ProbeResult = { info, unclean: [] };

  const formatStart = parseSeconds(out.format?.start_time);
  if (out.format?.format_name) result.formatName = out.format.format_name;

  if (!video) {
    info.startTime = parseSeconds(audio?.start_time) ?? formatStart ?? 0;
  } else {
    // Source time 0 is the video's first presentation time; unknown stays unknown (the reader refuses it).
    const start = parseSeconds(video.start_time);
    if (start !== undefined) info.startTime = start;
    const avg = parseRate(video.avg_frame_rate);
    const nominal = parseRate(video.r_frame_rate);
    const rotation = readRotation(video);
    const swap = rotation === 90 || rotation === 270;
    const sar = parseSar(video.sample_aspect_ratio);
    if (video.width !== undefined && video.height !== undefined) {
      // display size in square pixels: anamorphic width corrected (rounded to even), then rotated
      const w = sar ? Math.max(2, Math.round((video.width * sar.num) / sar.den / 2) * 2) : video.width;
      info.width = swap ? video.height : w;
      info.height = swap ? w : video.height;
    }
    if (sar) info.sar = `${sar.num}:${sar.den}`;
    const fps = avg ?? nominal;
    if (fps !== undefined) info.fps = fps;
    info.vfr = avg !== undefined && nominal !== undefined && Math.abs(avg - nominal) / nominal > 0.005;
    if (video.codec_name) info.videoCodec = video.codec_name;
    info.rotation = rotation;
    if (video.index !== undefined) {
      info.videoStream = video.index;
      result.videoStreamIndex = video.index;
    }
    if (video.pix_fmt) {
      info.pixFmt = video.pix_fmt;
      info.hasAlpha = pixFmtHasAlpha(video.pix_fmt);
    }
    if (video.tags?.["alpha_mode"] === "1" || video.tags?.["ALPHA_MODE"] === "1") info.hasAlpha = true; // VP8/VP9 alpha in WebM
    info.colorMatrix = colorMatrixFor(video.color_space, video.height);
    if (nominal !== undefined) result.nominalFps = nominal;
    if (video.r_frame_rate && nominal !== undefined) result.nominalRate = video.r_frame_rate;

    // Timestamps: packets without pts at the start, and where the video really ends.
    let ptsMissing = false;
    let videoDuration: number | undefined;
    if (video.index !== undefined) {
      // the first 20 s of packets: cheap even for 3-hour files
      const head = await readPackets(file, video.index, "%+20");
      ptsMissing = head !== undefined && head.packets.some((pk) => pk.pts === undefined);
      if (head && !ptsMissing && ptsAreUneven(head.packets.map((pk) => pk.pts!))) info.vfr = true;
      const fileEnd = (formatStart ?? 0) + (Number.isFinite(formatDuration) ? formatDuration : 0);
      const tail = await readPackets(file, video.index, `${Math.max(0, fileEnd - 3).toFixed(6)}%`);
      if (tail && start !== undefined) {
        let end = -Infinity;
        for (const pk of tail.packets) if (pk.pts !== undefined) end = Math.max(end, (pk.pts + (pk.duration ?? 0)) * tail.tb);
        if (Number.isFinite(end) && end > start) videoDuration = Math.round((end - start) * 1e6) / 1e6;
      }
    }
    if (videoDuration === undefined) {
      const sd = Number(video.duration);
      if (Number.isFinite(sd) && sd > 0) videoDuration = sd;
    }
    // Clip bounds use the video's own clock: its presentation interval, not the container's end.
    if (videoDuration !== undefined) info.duration = videoDuration;
    result.unclean = uncleanReasons({
      vfr: info.vfr, formatName: result.formatName, startTime: info.startTime, ptsMissing, videoDuration,
      formatDuration: Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : undefined,
    });
  }
  if (audio) {
    if (audio.codec_name) info.audioCodec = audio.codec_name;
    const rate = Number(audio.sample_rate);
    if (Number.isFinite(rate) && rate > 0) info.sampleRate = rate;
    if (audio.channels) info.channels = audio.channels;
  }
  return result;
}

/**
 * Reads a media file's metadata with ffprobe. Width and height are as displayed (anamorphic
 * width corrected by the sample aspect ratio, swapped for 90/270 degree rotation); `startTime` is
 * the video stream's first presentation time (source time 0; undefined when the file has none);
 * `duration` of a video file is the video's presentation interval; `vfr` is true when `r_frame_rate` and
 * `avg_frame_rate` differ by more than 0.5 %, or the first 20 s of timestamps are unevenly spaced.
 * @throws AiveError MEDIA_NOT_FOUND for a missing file, MEDIA_UNREADABLE when it is not media,
 *   MEDIA_UNSUPPORTED for still images and zero-duration video.
 */
export async function probe(file: string, opts: { fingerprint?: string } = {}): Promise<MediaInfo> {
  return (await probeStreams(file, opts)).info;
}
