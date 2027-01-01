/**
 * Core data model of an aive project (`project.aive.json`), see SPEC.md §3.2.
 *
 * This file is the shared contract between schema, timeline, engine, compositor,
 * versions, preview and plugins. Change it only together with the JSON Schema
 * (`src/core/schema/project.schema.json`) and the timeline model.
 */

/** Current project schema version written by this core. */
export const SCHEMA_VERSION = "1.0";

/** Name of the project file inside a project folder. */
export const PROJECT_FILE = "project.aive.json";

/** Time in seconds (float, millisecond precision). Snapped to frames at render. */
export type Seconds = number;

/** The whole edit. One JSON file per project. */
export interface Project {
  /** Schema version, e.g. "1.0". Older files are migrated forward by the core. */
  aive: string;
  output: OutputSettings;
  /** Media used by the project, keyed by media id (e.g. "m1"). */
  media: Record<string, MediaRef>;
  /**
   * Tracks. Video and graphics tracks are composited in array order:
   * the first track is the bottom layer, later tracks are drawn on top.
   */
  tracks: Track[];
  /** Captions block, owned by the captions plugin (Phase 4). */
  captions?: PluginBlock;
}

/** Output format of the render. */
export interface OutputSettings {
  width: number;
  height: number;
  fps: number;
  /** Export preset name, e.g. "youtube" (export-presets plugin, Phase 4). */
  preset?: string;
  /** Background colour where no layer covers the frame, `#RRGGBB`. Default `#000000`. */
  background?: string;
}

/** A media file referenced by the project. Paths are relative to the project folder. */
export interface MediaRef {
  /** Source file path (relative to the project folder, or `~library/…` for the global library). */
  path: string;
  /** Low-res preview proxy, relative to the project folder. Written by import. */
  proxy?: string;
  /** Constant-frame-rate copy of a variable-frame-rate source. Used instead of `path` when present. */
  normalized?: string;
  /** Probed metadata, written by import. Treat as read-only. */
  info?: MediaInfo;
}

/** Metadata of a media file, from ffprobe. */
export interface MediaInfo {
  /** Duration in seconds. */
  duration: Seconds;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Display width in square pixels (after rotation and sample aspect ratio). */
  width?: number;
  /** Display height in square pixels (after rotation). */
  height?: number;
  /** Presentation time of the first frame in the container; source time 0 = this instant. */
  startTime?: Seconds;
  /** Absolute ffprobe index of the video stream aive decodes (cover art excluded). */
  videoStream?: number;
  /** Sample aspect ratio as "num:den" when not 1:1 (anamorphic sources). */
  sar?: string;
  /** Decoded pixel format, e.g. "yuv420p", "yuva420p". */
  pixFmt?: string;
  /** True when the picture carries an alpha channel. */
  hasAlpha?: boolean;
  /** YUV→RGB matrix to decode with ("bt709", "bt601", "bt2020"); untagged sources get bt709 if height ≥ 720, else bt601. */
  colorMatrix?: string;
  /** Average frame rate (frames per second). */
  fps?: number;
  /** True when the source has a variable frame rate. */
  vfr?: boolean;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  /** Display rotation in degrees (phone footage), already applied by ffmpeg autorotate. */
  rotation?: number;
  /** Quick content fingerprint (size + sampled sha256), used as cache key. */
  fingerprint: string;
}

/** Any track. */
export type Track = VideoTrack | AudioTrack | GraphicsTrack;

/** The kinds of tracks. */
export type TrackKind = Track["kind"];

/** Fields shared by every track. */
export interface TrackBase {
  id: string;
  /** Mute all audio of this track. */
  muted?: boolean;
  /** Hide all pictures of this track. */
  hidden?: boolean;
}

/** A track of media clips whose pictures (and audio) are used. */
export interface VideoTrack extends TrackBase {
  kind: "video";
  clips: Clip[];
}

/** A track of media clips whose audio only is used. */
export interface AudioTrack extends TrackBase {
  kind: "audio";
  clips: Clip[];
}

/** A track of plugin-rendered items (custom visuals, Phase 4). */
export interface GraphicsTrack extends TrackBase {
  kind: "graphics";
  items: GraphicsItem[];
}

/**
 * A piece of a media file placed on the timeline.
 * It plays source range [in, out) starting at timeline time `at`,
 * so it occupies timeline range [at, at + (out - in)).
 */
export interface Clip {
  id: string;
  /** Media id (key of `Project.media`). */
  media: string;
  /** Source in-point in seconds. Default 0. */
  in?: Seconds;
  /** Source out-point in seconds. Default: media duration. */
  out?: Seconds;
  /** Timeline start in seconds. */
  at: Seconds;
  /** Linear audio gain, 1 = unchanged. Default 1. */
  volume?: number;
  /** Mute this clip's audio. */
  muted?: boolean;
  /** Static placement of the picture. */
  transform?: Transform;
  /** Plugin effects, each namespaced by `plugin`. */
  effects?: Effect[];
  /** Ducking mode, owned by the audio plugin (Phase 3). */
  duck?: string | number;
}

/** How a clip's picture is placed in the output frame. */
export interface Transform {
  /** How the source fits the output frame before scaling. Default "contain". */
  fit?: "contain" | "cover" | "stretch";
  /** Extra scale on top of the fit, 1 = fitted size. Default 1. */
  scale?: number;
  /** Horizontal offset of the picture centre from the frame centre, in output pixels. Default 0. */
  x?: number;
  /** Vertical offset of the picture centre from the frame centre, in output pixels. Default 0. */
  y?: number;
  /** 0 = invisible, 1 = opaque. Default 1. */
  opacity?: number;
}

/** A plugin-owned block. The plugin's schema validates all other fields. */
export interface PluginBlock {
  plugin: string;
  [field: string]: unknown;
}

/** An effect applied to a clip, owned by a plugin. */
export type Effect = PluginBlock;

/** An item on a graphics track, rendered by a plugin. */
export interface GraphicsItem extends PluginBlock {
  id: string;
  at: Seconds;
  dur: Seconds;
}

/** One problem found by the validator, written so Claude can act on it. */
export interface Issue {
  /** Where: a readable path into the project, e.g. `tracks[0].clips[1].out`. */
  path: string;
  /** What is wrong, in one sentence. */
  problem: string;
  /** How to fix it, in one sentence. */
  fix: string;
  severity: "error" | "warning";
  /** Who reported it: "core" or a plugin name. */
  source: string;
}

/* ───────────────────────── Analysis (Phase 2) ─────────────────────────
 * Results of analysing one media file, stored per media under `.aive/vision/<media-id>/`
 * by `src/core/analysis.ts`, keyed by the media fingerprint (re-import is free).
 * All times are SOURCE times of that media (seconds from its first frame).
 */

/** One transcribed word. */
export interface TranscriptWord {
  /** The word as spoken, without surrounding spaces (punctuation attached, e.g. "phone,"). */
  w: string;
  /** Start and end in source seconds. */
  t0: Seconds;
  t1: Seconds;
  /** Recogniser confidence 0..1. */
  p: number;
}

/** A sentence-like run of words, as the recogniser segmented it. */
export interface TranscriptSegment {
  t0: Seconds;
  t1: Seconds;
  text: string;
  /** Index range [first, end) into `Transcript.words`. */
  words: [number, number];
}

/** Word-timestamped transcript of one media file. */
export interface Transcript {
  /** Detected or configured language code, e.g. "en", "de"; `"none"` when there is nothing to transcribe (no audio track, or no speech found with automatic detection). */
  language: string;
  /** Model used, e.g. "base", "small.en". */
  model: string;
  words: TranscriptWord[];
  segments: TranscriptSegment[];
}

/** A shot: a continuous run of frames between two scene changes. */
export interface Shot {
  /** 1-based shot number within the media. */
  n: number;
  t0: Seconds;
  t1: Seconds;
  /** Scene-change score (0–100) at the shot start; 100 for the first shot. */
  score: number;
  /** What is on screen, written by the vision subagent (empty until described). */
  description?: string;
}

/** A detected silence in a media file's audio. */
export interface Silence {
  t0: Seconds;
  t1: Seconds;
}

/** One image of a contact sheet: which frames are in which cell. */
export interface ContactSheet {
  /** PNG path, absolute. */
  path: string;
  width: number;
  height: number;
  /** Cells in reading order (left→right, top→bottom). */
  cells: { t: Seconds; label: string }[];
  /** Rough image-token cost for Claude (width·height/750). */
  tokens: number;
}
