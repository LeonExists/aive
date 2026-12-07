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
  disposition?: { attached_pic?: number };
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number }>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string };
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

/** Result of {@link probeStreams}. */
export interface ProbeResult {
  info: MediaInfo;
  /** ffprobe stream index of the video stream the info describes (cover art is skipped). */
  videoStreamIndex?: number;
  /** Nominal (`r_frame_rate`) frame rate of that video stream. */
  nominalFps?: number;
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
  const result: ProbeResult = { info };

  if (video) {
    const avg = parseRate(video.avg_frame_rate);
    const nominal = parseRate(video.r_frame_rate);
    const rotation = readRotation(video);
    const swap = rotation === 90 || rotation === 270;
    if (video.width !== undefined && video.height !== undefined) {
      info.width = swap ? video.height : video.width;
      info.height = swap ? video.width : video.height;
    }
    const fps = avg ?? nominal;
    if (fps !== undefined) info.fps = fps;
    info.vfr = avg !== undefined && nominal !== undefined && Math.abs(avg - nominal) / nominal > 0.005;
    if (video.codec_name) info.videoCodec = video.codec_name;
    info.rotation = rotation;
    if (video.index !== undefined) result.videoStreamIndex = video.index;
    if (nominal !== undefined) result.nominalFps = nominal;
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
 * Reads a media file's metadata with ffprobe. Width and height are as displayed
 * (swapped for 90/270 degree rotation); `vfr` is true when `r_frame_rate` and
 * `avg_frame_rate` differ by more than 0.5 %.
 * @throws AiveError MEDIA_NOT_FOUND for a missing file, MEDIA_UNREADABLE when it is not media,
 *   MEDIA_UNSUPPORTED for still images and zero-duration video.
 */
export async function probe(file: string, opts: { fingerprint?: string } = {}): Promise<MediaInfo> {
  return (await probeStreams(file, opts)).info;
}
