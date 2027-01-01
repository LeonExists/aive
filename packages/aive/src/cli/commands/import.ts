/** `aive import <files…>`: add media to the project. Resumable: the entry is saved before the slow proxy step. */
import path from "node:path";
import { isAiveError } from "../../core/errors.ts";
import { resolveMediaPath } from "../../core/media-path.ts";
import { readProject, writeProject } from "../../core/project.ts";
import { formatTime, resolveClips } from "../../core/timeline.ts";
import { saveVersion } from "../../core/versions.ts";
import type { ImportedMedia, ImportStage } from "../../engine/import.ts";
import type { ImportHookMedia } from "../../core/plugin-api.ts";
import type { MediaRef, Project } from "../../core/types.ts";
import { flag, parseCommandArgs } from "../args.ts";
import { prepareProject, withAbortOnSignals, type CliContext, type CoreCommand } from "./shared.ts";

const USAGE = "aive import <files…> [--copy] [--no-proxy] [--no-hooks]";

/**
 * Progress reporter for `onProgress`: a rewritten line on a terminal, otherwise one plain line on stderr per
 * 10 % step (`import m1 proxy 40%`), so a log shows how far a long conversion is. Never writes to stdout.
 */
export function importProgress(ctx: CliContext, tty: boolean = process.stderr.isTTY === true): (id: string, stage: ImportStage, fraction: number) => void {
  const lastStep = new Map<string, number>();
  return (id, stage, fraction) => {
    const pct = Math.round(fraction * 100);
    if (tty) {
      ctx.progress(`${id}: ${stage} ${pct}%`);
      return;
    }
    if (stage === "probe") return;
    const key = `${id}:${stage}`;
    const step = Math.floor(pct / 10);
    if (step <= (lastStep.get(key) ?? -1)) return;
    lastStep.set(key, step);
    ctx.log(`import ${id} ${stage} ${step * 10}%`);
  };
}

/** The JSON facts about one imported file. */
function describe(m: ImportedMedia): Record<string, unknown> {
  const info = m.ref.info;
  return {
    id: m.id, path: m.ref.path, file: m.source, reused: m.reused,
    duration: info?.duration ?? null, fps: info?.fps ?? null, width: info?.width ?? null, height: info?.height ?? null,
    hasAudio: info?.hasAudio ?? null, videoCodec: info?.videoCodec ?? null,
    normalized: m.ref.normalized ?? null, proxy: m.proxy, proxyPath: m.ref.proxy ?? null,
  };
}

/**
 * The hint printed after an import while the timeline has no clips (importing only adds media to the pool): the
 * `aive cut rough` call that places the first imported file, or null when something is on the timeline already.
 */
export function emptyTimelineHint(project: Project, imported: { id: string; ref: MediaRef }[]): string | null {
  if (resolveClips(project).length > 0) return null;
  const first = imported.find((m) => (m.ref.info?.duration ?? 0) > 0);
  if (first === undefined) return null;
  return `The timeline is empty. Place the footage: aive cut rough ${first.id} 0-${formatTime(first.ref.info?.duration ?? 0)} --why "<why>"`;
}

/** What happened when one plugin's `import` hook ran for one media file. */
export interface HookOutcome {
  plugin: string;
  media: string;
  ok: boolean;
  error?: string;
}

/** A media entry that is saved in the project and ready for the plugins' `import` hooks. */
interface HookTarget {
  id: string;
  ref: MediaRef;
  reused: boolean;
}

/** What an `import` hook receives for one media: absolute decode path, proxy (when there is one) and a copy of the entry. */
function hookMedia(dir: string, t: HookTarget): ImportHookMedia {
  const file = resolveMediaPath(dir, t.ref, "source");
  const proxyFile = t.ref.proxy === undefined ? file : resolveMediaPath(dir, t.ref, "proxy");
  return { id: t.id, file, reused: t.reused, projectDir: dir, ref: structuredClone(t.ref), ...(proxyFile === file ? {} : { proxy: proxyFile }) };
}

/**
 * Runs every enabled plugin's `import` hook for each media (after the import saved it). A failing hook, or a media
 * whose files cannot be found, is printed as a warning and recorded, never thrown: the import stays. After Ctrl+C the
 * remaining hooks are skipped and recorded as cancelled (running `aive import` on the files again runs them, reusing
 * cached work).
 */
async function runImportHooks(ctx: CliContext, dir: string, targets: HookTarget[], signal: AbortSignal): Promise<HookOutcome[]> {
  const hooks = ctx.host.importHooks();
  const outcomes: HookOutcome[] = [];
  if (hooks.length === 0) return outcomes;
  const hookCtx = ctx.host.context({ signal });
  const failed = (plugin: string, media: string, err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    const hint = isAiveError(err) && err.hint !== "" ? ` (${err.hint})` : "";
    ctx.log(`warning: ${plugin} could not process ${media}: ${error}${hint}`);
    outcomes.push({ plugin, media, ok: false, error });
  };
  let cancelled = false;
  for (const t of targets) {
    let media: ImportHookMedia | undefined;
    let buildError: unknown;
    try {
      media = hookMedia(dir, t);
    } catch (err) {
      buildError = err;
    }
    for (const hook of hooks) {
      if (signal.aborted) {
        if (!cancelled) ctx.log("warning: cancelled; the remaining plugin steps were skipped. Run `aive import` on the files again to finish them.");
        cancelled = true;
        outcomes.push({ plugin: hook.plugin, media: t.id, ok: false, error: "cancelled" });
        continue;
      }
      if (media === undefined) {
        failed(hook.plugin, t.id, buildError);
        continue;
      }
      try {
        await hook.run(media, hookCtx);
        outcomes.push({ plugin: hook.plugin, media: t.id, ok: true });
      } catch (err) {
        failed(hook.plugin, t.id, err);
      }
      ctx.progress(null);
    }
  }
  return outcomes;
}

/** The `import` command. */
export const importCommand: CoreCommand = {
  name: "import",
  summary: "Add video, audio or image files to the project",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { copy: { type: "boolean" }, "no-proxy": { type: "boolean" }, "no-hooks": { type: "boolean" } }, USAGE, { min: 1, max: Infinity });
    const files = parsed.positionals.map((f) => path.resolve(ctx.cwd, f));
    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const settings = ctx.settings();
    const proxies = settings.get("preview.enabled") === true && !flag(parsed, "no-proxy");
    const proxyHeight = settings.get("preview.proxyHeight") as number;

    const { importMedia } = await import("../../engine/import.ts");
    const versions: number[] = [];
    let result: { imported: ImportedMedia[] } | undefined;
    let failure: unknown;
    let hooks: HookOutcome[] = [];
    /** Media saved so far: what the hooks can work on even when a later file fails. `done`: entry and (wanted) proxy exist. */
    const checkpointed = new Map<string, HookTarget & { source: string; done: boolean }>();
    await withAbortOnSignals(async (signal) => {
      try {
        result = await importMedia(dir, project, files, {
          proxies,
          proxyHeight,
          copy: flag(parsed, "copy"),
          signal,
          onProgress: importProgress(ctx),
          // Save as we go: the entry before the proxy (hours for a long source), the proxy once it exists.
          onCheckpoint: async (current, cp) => {
            await writeProject(dir, current);
            const label = `${cp.id} (${path.basename(cp.source)})`;
            const message = cp.stage === "proxy" ? `Added proxy for ${label}` : cp.reused ? `Refreshed ${label}` : `Imported ${label}`;
            const version = await saveVersion(dir, { message, source: "cli" });
            if (version) versions.push(version.n);
            const ref = current.media[cp.id]!;
            checkpointed.set(cp.id, { id: cp.id, ref, reused: cp.reused, source: cp.source, done: cp.stage === "proxy" || !(proxies && ref.info?.hasVideo === true) });
          },
        });
      } catch (err) {
        failure = err; // rethrown below, after the plugins had their turn on what was saved
      } finally {
        ctx.progress(null);
      }
      // Plugins (index, transcript, …) work on what is saved now; they cannot undo the import. Not after Ctrl+C.
      const targets: HookTarget[] = result === undefined ? [...checkpointed.values()] : result.imported.map((m) => ({ id: m.id, ref: m.ref, reused: m.reused }));
      if (!flag(parsed, "no-hooks") && !signal.aborted) hooks = await runImportHooks(ctx, dir, targets, signal);
    });
    if (failure !== undefined) {
      const finished = new Set([...checkpointed.values()].filter((m) => m.done).flatMap((m) => [m.source, path.basename(m.source)]));
      const copy = flag(parsed, "copy");
      const left = files.filter((f) => !finished.has(f) && !(copy && finished.has(path.basename(f))));
      if (finished.size > 0 && left.length > 0) ctx.log(`Not finished: ${left.map((f) => path.basename(f)).join(", ")}. Run \`aive import ${left.map((f) => `"${f}"`).join(" ")}\` again to finish (files that are done are skipped).`);
      throw failure;
    }
    const { imported } = result!;
    const fresh = imported.filter((m) => !m.reused);
    const version = versions.at(-1) ?? null;
    const lines = imported.map((m) => {
      const info = m.ref.info;
      const size = info?.width !== undefined && info.height !== undefined ? `${info.width}x${info.height}` : "audio";
      const extra = [m.reused ? "already in project" : undefined, m.proxy === "done" ? "proxy" : undefined, m.ref.normalized !== undefined ? "normalized to constant frame rate" : undefined].filter((x) => x !== undefined);
      return `${m.id}  ${path.basename(m.source)}  ${formatTime(info?.duration ?? 0)}  ${size}${extra.length > 0 ? `  (${extra.join(", ")})` : ""}`;
    });
    const saved = version === null ? "" : ` (saved as v${version})`;
    const head = fresh.length === 0 ? `Nothing new to import${version === null ? "" : saved}.` : `Imported ${fresh.length} file${fresh.length === 1 ? "" : "s"}${saved}.`;
    const failed = hooks.filter((h) => !h.ok);
    const hookNote = failed.length === 0 ? [] : [`${failed.length} plugin step${failed.length === 1 ? "" : "s"} failed (see warnings above); the import itself is saved. Run \`aive import\` on the file again to retry.`];
    const next = emptyTimelineHint(await readProject(dir), imported);
    return { data: { version, versions, warnings, manualEditVersion, imported: imported.map(describe), hooks, next }, text: [head, ...lines, ...hookNote, ...(next === null ? [] : [next])].join("\n") };
  },
};
