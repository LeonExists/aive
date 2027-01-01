/**
 * Contract between the aive core and plugins, see SPEC.md §4.
 *
 * A plugin is a folder with `aive-plugin.json` (a {@link PluginManifest}) and a
 * main module (default `index.ts`) whose default export is an {@link AivePlugin}.
 */
import type { Issue, MediaRef, Project } from "./types.ts";
import type { ValidationResult } from "./validate.ts";

/** Hook names a plugin may declare (initial set from SPEC.md §4). */
export const HOOK_NAMES = [
  "import",
  "analyze",
  "validate",
  "render.frame",
  "render.audio",
  "export",
  "preview",
  "cli",
] as const;

/** One hook name. */
export type HookName = (typeof HOOK_NAMES)[number];

/** Contents of `aive-plugin.json`. Paths are relative to the plugin folder. */
export interface PluginManifest {
  name: string;
  version: string;
  /** Semver range of the core version this plugin needs, e.g. "^1.0.0". */
  core: string;
  description: string;
  /** Main module, default "index.ts". */
  main?: string;
  /** JSON Schema for this plugin's blocks (`{ "plugin": "<name>", … }`) in the project file. */
  schema?: string;
  /** Plugin settings with defaults and explanations (array of setting definitions). */
  settings?: string;
  /** Claude skill folders this plugin ships. */
  skills?: string[];
  /** Visual component folders. */
  components?: string[];
  /** Preset folders. */
  presets?: string[];
  /** Hooks the plugin implements. */
  hooks?: HookName[];
}

/** Context passed to every hook. */
export interface PluginContext {
  /** Absolute path of the project folder, when a project is open. */
  projectDir?: string;
  /** Read a resolved setting value (core or plugin setting). */
  setting(key: string): unknown;
  /** Validates a project document with every enabled plugin's checks (what `aive validate` does). Provided by the host. */
  validate?(doc: unknown): Promise<ValidationResult>;
  /**
   * The stable core API for plugins. Plugins use only this (plus `import type` from core) —
   * never runtime imports of core files — so they keep working when installed outside the
   * package (AIVE_HOME/plugins). Provided by the host.
   */
  aive: AiveSdk;
  /** Cancelled when the user presses Ctrl+C; pass it to long-running work. */
  signal?: AbortSignal;
}

/**
 * Stable core API handed to plugins (`ctx.aive`). Grouped by area; each member is the core
 * function of the same name, so its TSDoc lives in the core module. Additive changes only
 * within a CORE_VERSION major.
 */
export interface AiveSdk {
  /** Core version plugins are checked against, e.g. "1.0.0". */
  version: string;
  /** Build an AiveError (code, message, one-sentence hint) without importing the class. */
  error(code: string, message: string, hint: string, details?: Record<string, unknown>): Error;
  /** Progress line for long work (shown on stderr, throttled by the CLI). fraction 0..1. */
  progress(label: string, fraction: number): void;
  /** Informational line on stderr (never stdout, so --json stays clean). */
  log(line: string): void;
  paths: {
    project: typeof import("./paths.ts").projectPaths;
    global: typeof import("./paths.ts").globalPaths;
    /** Per-plugin scratch/cache folder inside the project: `<project>/.aive/plugins/<plugin>/` (created on demand). */
    pluginDir(projectDir: string, plugin: string): Promise<string>;
  };
  project: {
    read: typeof import("./project.ts").readProject;
    readRaw: typeof import("./project.ts").readProjectRaw;
    write: typeof import("./project.ts").writeProject;
    /** Validate with every enabled plugin (same as PluginContext.validate). */
    validate(doc: unknown): Promise<ValidationResult>;
    /** Throw the standard VALIDATION_FAILED error for a failed result. */
    validationError: typeof import("./validate.ts").validationError;
    saveVersion: typeof import("./versions.ts").saveVersion;
    isDirty: typeof import("./versions.ts").isDirty;
    currentVersion: typeof import("./versions.ts").currentVersion;
    /**
     * If the project file has an unsaved manual edit and it validates, save it as its own version
     * (auto "what" summary). Returns the version number saved, or null when there was nothing to save.
     * Throws VALIDATION_FAILED when the edit is invalid.
     */
    saveManualEdit(dir: string): Promise<number | null>;
  };
  timeline: Pick<
    typeof import("./timeline.ts"),
    | "clipRange" | "resolveClips" | "timelineDuration" | "activeAt" | "activeAtFrame" | "clipFrames" | "frameAt"
    | "frameCount" | "frameTime" | "sourceTimeAtFrame" | "sourceTime" | "sourceToTimeline" | "spans" | "formatTime" | "parseTime" | "parseRange" | "canonicalFps"
  >;
  /** Pure, immutable timeline edit operations (moved to core from the cut plugin). */
  edit: Pick<typeof import("./edit.ts"), "trim" | "split" | "remove" | "deleteRange" | "deleteRanges" | "move" | "pack" | "roughCut" | "nextClipId">;
  /** "Did you mean" helpers for user input (additive to the orchestrator contract, needed by the cut plugin). */
  suggest: Pick<typeof import("./suggest.ts"), "closest" | "didYouMean">;
  media: {
    resolvePath: typeof import("./media-path.ts").resolveMediaPath;
    probe: typeof import("../engine/probe.ts").probe;
    fingerprint: typeof import("../engine/fingerprint.ts").fingerprint;
  };
  ffmpeg: {
    binaries: typeof import("../engine/ffmpeg.ts").resolveBinaries;
    run: typeof import("../engine/ffmpeg.ts").runFfmpeg;
    probeJson: typeof import("../engine/ffmpeg.ts").runFfprobeJson;
  };
  fs: {
    /** Write a file atomically (temp file + rename, parent folders created), so a crash never leaves half a file. */
    writeAtomic: typeof import("./fsutil.ts").writeFileAtomic;
  };
  process: {
    /** Run a program with an argument array (no shell): line callbacks for stdout/stderr, abort via `signal`, optional timeout. */
    run: typeof import("../engine/process.ts").runProcess;
  };
  /** Locate a bundled tool binary other than ffmpeg (e.g. "whisper-cli"): env AIVE_<NAME> → AIVE_HOME/bin → PATH. */
  tool: typeof import("../engine/tools.ts").resolveTool;
  /** Path of the ggml whisper model `<name>` (`<models>/whisper/ggml-<name>.bin`); throws MODEL_NAME_INVALID for a name that is not plain (no path tricks). */
  whisperModelPath: typeof import("../engine/tools.ts").whisperModelPath;
  frames: {
    renderTimeline: typeof import("../compositor/frames.ts").renderFrames;
    renderSource: typeof import("../compositor/frames.ts").renderSourceFrames;
    /** Like `renderTimeline` but returns the pictures as RGBA buffers (no PNG files), e.g. for contact sheets: `(dir, project, times, { width?, signal? })`. */
    renderTimelineImages: typeof import("../compositor/frames.ts").renderFrameImages;
    /** Like `renderSource` but returns RGBA buffers: `(dir, project, mediaId, times, { width?, signal? })`. */
    renderSourceImages: typeof import("../compositor/frames.ts").renderSourceFrameImages;
    sampleRange: typeof import("../compositor/frames.ts").sampleRange;
    /** Timestamp-labelled contact sheets (grid of frames) for Claude to look at. */
    contactSheets: typeof import("../compositor/sheet.ts").renderContactSheets;
    /** Deterministic PNG bytes from an RGBA buffer (compressed off the main thread): `(rgba, width, height)`. */
    encodePng: typeof import("../compositor/png.ts").encodePngAsync;
    /** Decodes an 8-bit RGB/RGBA PNG (what aive itself writes, e.g. index thumbnails) to RGBA: `(png) => { data, width, height }`. */
    decodePng: typeof import("../compositor/png.ts").decodePng;
  };
  /** Per-media analysis results, cached by media fingerprint under `.aive/vision/<media-id>/`. */
  analysis: Pick<typeof import("./analysis.ts"), "readAnalysis" | "readLatestAnalysis" | "writeAnalysis" | "deleteAnalysis" | "analysisDir" | "analysisStatus">;
}

/** What the `import` hook receives for each imported (or re-imported) media file. */
export interface ImportHookMedia {
  id: string;
  /** Absolute path of the file aive decodes (normalized copy when there is one). */
  file: string;
  /** True when this media was already in the project (re-import): cached analysis should be reused. */
  reused: boolean;
  /** Absolute path of the project folder. */
  projectDir: string;
  /** The media entry as saved in the project (info with fingerprint and duration, normalized path, …). */
  ref: MediaRef;
  /** Absolute path of the preview proxy, when there is one (low resolution, fast to decode). */
  proxy?: string;
}

/** Result of a CLI command: data for `--json`, text for humans. */
export interface CommandResult {
  data: unknown;
  text: string;
}

/** A CLI subcommand. Plugins register these through the `cli` hook. */
export interface CliCommand {
  /** Command path, e.g. "cut" (invoked as `aive cut …`). */
  name: string;
  /** One-line summary for `aive help`. */
  summary: string;
  /** Usage text, e.g. "aive cut trim <clip> [--in s] [--out s]". */
  usage: string;
  /** Run with the arguments after the command name. Throw AiveError on user errors. */
  run(args: string[], ctx: PluginContext): Promise<CommandResult>;
}

/** What a plugin's main module exports (as default). All hooks are optional. */
export interface AivePlugin {
  /** Extra checks on the whole project, beyond the plugin's JSON Schema. */
  validate?(project: Project, ctx: PluginContext): Issue[] | Promise<Issue[]>;
  /** CLI subcommands. */
  cli?: CliCommand[];
  /**
   * Runs after `aive import` has saved the media entry (and proxy). Long work (transcription,
   * indexing) must be resumable and honour `ctx.signal`; errors are reported but do not undo
   * the import. `aive import --no-hooks` skips it.
   */
  import?(media: ImportHookMedia, ctx: PluginContext): Promise<void>;
}
