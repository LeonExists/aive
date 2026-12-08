/** `aive import <files…>`: add media to the project. Resumable: the entry is saved before the slow proxy step. */
import path from "node:path";
import { writeProject } from "../../core/project.ts";
import { formatTime } from "../../core/timeline.ts";
import { saveVersion } from "../../core/versions.ts";
import type { ImportedMedia, ImportStage } from "../../engine/import.ts";
import { flag, parseCommandArgs } from "../args.ts";
import { prepareProject, withAbortOnSignals, type CliContext, type CoreCommand } from "./shared.ts";

const USAGE = "aive import <files…> [--copy] [--no-proxy]";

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

/** The `import` command. */
export const importCommand: CoreCommand = {
  name: "import",
  summary: "Add video, audio or image files to the project",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { copy: { type: "boolean" }, "no-proxy": { type: "boolean" } }, USAGE, { min: 1, max: Infinity });
    const files = parsed.positionals.map((f) => path.resolve(ctx.cwd, f));
    const { dir, project, warnings, manualEditVersion } = await prepareProject(ctx, { validate: true });
    const settings = ctx.settings();
    const proxies = settings.get("preview.enabled") === true && !flag(parsed, "no-proxy");
    const proxyHeight = settings.get("preview.proxyHeight") as number;

    const { importMedia } = await import("../../engine/import.ts");
    const versions: number[] = [];
    let result;
    try {
      result = await withAbortOnSignals((signal) => importMedia(dir, project, files, {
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
          const saved = await saveVersion(dir, { message, source: "cli" });
          if (saved) versions.push(saved.n);
        },
      }));
    } finally {
      ctx.progress(null);
    }
    const { imported } = result;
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
    return { data: { version, versions, warnings, manualEditVersion, imported: imported.map(describe) }, text: `${head}\n${lines.join("\n")}` };
  },
};
