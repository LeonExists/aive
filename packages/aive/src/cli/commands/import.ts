/** `aive import <files…>`: add media to the project. */
import path from "node:path";
import { writeProject } from "../../core/project.ts";
import { formatTime } from "../../core/timeline.ts";
import { saveVersion } from "../../core/versions.ts";
import { flag, parseCommandArgs } from "../args.ts";
import { prepareProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive import <files…> [--copy] [--no-proxy]";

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
    let result;
    try {
      result = await importMedia(dir, project, files, {
        proxies,
        proxyHeight,
        copy: flag(parsed, "copy"),
        onProgress: (id, stage, fraction) => ctx.progress(`${id}: ${stage} ${Math.round(fraction * 100)}%`),
      });
    } finally {
      ctx.progress(null);
    }
    const { imported } = result;
    const label = (m: (typeof imported)[number]): string => `${m.id} (${path.basename(m.source)})`;
    const fresh = imported.filter((m) => !m.reused);
    const updated = imported.filter((m) => m.reused && m.changed === true);
    let version: number | null = null;
    if (fresh.length > 0 || updated.length > 0) {
      await writeProject(dir, result.project);
      const what = [fresh.length > 0 ? `Imported ${fresh.map(label).join(", ")}` : "", updated.length > 0 ? `Refreshed ${updated.map(label).join(", ")}` : ""].filter((x) => x !== "").join("; ");
      const saved = await saveVersion(dir, { message: what, source: "cli" });
      version = saved?.n ?? null;
    }
    const lines = imported.map((m) => {
      const info = m.ref.info;
      const size = info?.width !== undefined && info.height !== undefined ? `${info.width}x${info.height}` : "audio";
      const extra = [m.reused ? "already in project" : undefined, m.ref.proxy !== undefined ? "proxy" : undefined, m.ref.normalized !== undefined ? "normalized to constant frame rate" : undefined].filter((x) => x !== undefined);
      return `${m.id}  ${path.basename(m.source)}  ${formatTime(info?.duration ?? 0)}  ${size}${extra.length > 0 ? `  (${extra.join(", ")})` : ""}`;
    });
    const head = fresh.length === 0 ? "Nothing new to import." : `Imported ${fresh.length} file${fresh.length === 1 ? "" : "s"}${version === null ? "" : ` (saved as v${version})`}.`;
    const data = { version, warnings, manualEditVersion, imported: imported.map((m) => ({ id: m.id, file: m.source, reused: m.reused, duration: m.ref.info?.duration ?? null, width: m.ref.info?.width ?? null, height: m.ref.info?.height ?? null, proxy: m.ref.proxy ?? null, normalized: m.ref.normalized ?? null })) };
    return { data, text: `${head}\n${lines.join("\n")}` };
  },
};
