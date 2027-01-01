/**
 * Builds the {@link AiveSdk} that every plugin receives as `ctx.aive` (see `core/plugin-api.ts`).
 * Each member is the core function of the same name, so plugins never import core files at runtime
 * and keep working when installed outside the package.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { analysisDir, analysisStatus, deleteAnalysis, readAnalysis, readLatestAnalysis, writeAnalysis } from "../core/analysis.ts";
import { saveManualEdit } from "../core/describe-edit.ts";
import { deleteRange, deleteRanges, move, nextClipId, pack, remove, roughCut, split, trim } from "../core/edit.ts";
import { AiveError } from "../core/errors.ts";
import { writeFileAtomic } from "../core/fsutil.ts";
import { resolveMediaPath } from "../core/media-path.ts";
import { globalPaths, projectPaths } from "../core/paths.ts";
import type { AiveSdk } from "../core/plugin-api.ts";
import { readProject, readProjectRaw, writeProject } from "../core/project.ts";
import { closest, didYouMean } from "../core/suggest.ts";
import {
  activeAt, activeAtFrame, canonicalFps, clipFrames, clipRange, formatTime, frameAt, frameCount, frameTime, parseRange, parseTime,
  resolveClips, sourceTime, sourceTimeAtFrame, sourceToTimeline, spans, timelineDuration,
} from "../core/timeline.ts";
import { validateProject, validationError, type PluginValidator } from "../core/validate.ts";
import { CORE_VERSION } from "../core/version.ts";
import { currentVersion, isDirty, saveVersion } from "../core/versions.ts";
import { decodePng, encodePngAsync } from "../compositor/png.ts";
import { renderContactSheets } from "../compositor/sheet.ts";
import { renderFrameImages, renderFrames, renderSourceFrameImages, renderSourceFrames, sampleRange } from "../compositor/frames.ts";
import { fingerprint } from "../engine/fingerprint.ts";
import { resolveBinaries, runFfmpeg, runFfprobeJson } from "../engine/ffmpeg.ts";
import { probe } from "../engine/probe.ts";
import { runProcess } from "../engine/process.ts";
import { resolveTool, whisperModelPath } from "../engine/tools.ts";
import { NAME_RE } from "./manifest.ts";

/** What {@link createSdk} needs from the host and the CLI. */
export interface SdkOptions {
  /** Validators of the enabled plugins (read on every call, so plugins loaded later are included). */
  validators(): PluginValidator[];
  /** Names of installed-but-disabled plugins (only used to improve validation hints). */
  disabledPlugins?(): string[];
  /** Writes a line to stderr. Default: `process.stderr`. */
  log?(line: string): void;
  /** Shows progress of long work (label, fraction 0..1); the CLI throttles it. Default: ignored. */
  progress?(label: string, fraction: number): void;
}

/** Freezes an object and its plain sub-objects (not the functions), so one plugin cannot change what another sees. */
function deepFreeze<T extends object>(obj: T): T {
  for (const v of Object.values(obj)) if (typeof v === "object" && v !== null) deepFreeze(v);
  return Object.freeze(obj);
}

/** Builds the SDK for one host. The result is frozen. */
export function createSdk(opts: SdkOptions): AiveSdk {
  const validate: AiveSdk["project"]["validate"] = (doc) =>
    validateProject(doc, { plugins: opts.validators(), disabledPlugins: opts.disabledPlugins?.() ?? [] });

  return deepFreeze({
    version: CORE_VERSION,
    error: (code, message, hint, details) => new AiveError(code, message, hint, details),
    progress: (label, fraction) => opts.progress?.(label, Math.min(1, Math.max(0, fraction))),
    log: (line) => (opts.log ?? ((l: string) => void process.stderr.write(`${l}\n`)))(line),
    paths: {
      project: projectPaths,
      global: globalPaths,
      async pluginDir(projectDir, plugin) {
        if (!NAME_RE.test(plugin)) {
          throw new AiveError("PLUGIN_NAME_INVALID", `"${plugin}" is not a valid plugin name.`, "Plugin names use lower-case letters, digits and '-'.");
        }
        const dir = path.join(projectPaths(projectDir).dot, "plugins", plugin);
        await mkdir(dir, { recursive: true });
        return dir;
      },
    },
    project: {
      read: readProject,
      readRaw: readProjectRaw,
      write: writeProject,
      validate,
      validationError,
      saveVersion,
      isDirty,
      currentVersion,
      async saveManualEdit(dir) {
        if (!(await isDirty(dir))) return null;
        const result = await validate(await readProjectRaw(dir));
        if (!result.ok) throw validationError(result.errors, result.warnings);
        return (await saveManualEdit(dir))?.n ?? null;
      },
    },
    timeline: {
      clipRange, resolveClips, timelineDuration, activeAt, activeAtFrame, clipFrames, frameAt, frameCount, frameTime,
      sourceTimeAtFrame, sourceTime, sourceToTimeline, spans, formatTime, parseTime, parseRange, canonicalFps,
    },
    edit: { trim, split, remove, deleteRange, deleteRanges, move, pack, roughCut, nextClipId },
    suggest: { closest, didYouMean },
    media: { resolvePath: resolveMediaPath, probe, fingerprint },
    ffmpeg: { binaries: resolveBinaries, run: runFfmpeg, probeJson: runFfprobeJson },
    fs: { writeAtomic: writeFileAtomic },
    process: { run: runProcess },
    tool: resolveTool,
    whisperModelPath,
    frames: { renderTimeline: renderFrames, renderSource: renderSourceFrames, renderTimelineImages: renderFrameImages, renderSourceImages: renderSourceFrameImages, sampleRange, contactSheets: renderContactSheets, encodePng: encodePngAsync, decodePng },
    analysis: { readAnalysis, readLatestAnalysis, writeAnalysis, deleteAnalysis, analysisDir, analysisStatus },
  });
}
