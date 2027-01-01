/**
 * Built-in `cut` plugin: safe, exact, logged edit operations (trim, split, delete ranges, reorder, rough cut)
 * as `aive cut …` subcommands, plus a `validate` hook that flags flash frames.
 *
 * Every edit saves unsaved manual changes as their own version first, writes the project, then saves the cut
 * as one version with its summary (and `--why`) in the changelog.
 *
 * Plugin boundary: at runtime this file uses only `ctx.aive` (the SDK); core is imported for types only.
 */
import { parseArgs } from "node:util";
import type { OpResult } from "../../src/core/edit.ts";
import type { AivePlugin, AiveSdk, CliCommand, CommandResult, PluginContext } from "../../src/core/plugin-api.ts";
import type { Clip, Issue, Project } from "../../src/core/types.ts";

// ---------------------------------------------------------------------------
// validate

/** Warns about flash frames: clips shorter than `plugins.cut.minClipFrames` output frames. */
export function validate(project: Project, ctx: PluginContext): Issue[] {
  const setting = Number(ctx.setting("plugins.cut.minClipFrames"));
  const min = Number.isFinite(setting) && setting >= 1 ? setting : 3;
  const fps = project.output.fps;
  const { resolveClips, clipFrames } = ctx.aive.timeline;
  let clips;
  try {
    clips = resolveClips(project);
  } catch {
    return []; // a clip without a known out is the core validator's finding
  }
  const issues: Issue[] = [];
  for (const rc of clips) {
    const f = clipFrames(rc, fps);
    const frames = f.end - f.first;
    if (frames >= min) continue;
    const track = project.tracks[rc.trackIndex];
    const index = track !== undefined && track.kind !== "graphics" ? track.clips.indexOf(rc.clip) : 0;
    const longEnough = Math.round((rc.srcIn + min / fps) * 1000) / 1000;
    issues.push({
      path: `tracks[${rc.trackIndex}].clips[${index}]`,
      problem: `Clip "${rc.clip.id}" on ${rc.trackId} covers only ${frames} output frame${frames === 1 ? "" : "s"} (${(rc.end - rc.start).toFixed(3)} s), under the minimum of ${min}: a flash frame.`,
      fix: `Remove it with \`aive cut remove ${rc.clip.id} --why "flash frame"\`, or lengthen it with \`aive cut trim ${rc.clip.id} --out ${longEnough}\`.`,
      severity: "warning",
      source: "cut",
    });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// CLI

/** Parsed option values (what parseArgs returns). */
type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

/** One `aive cut <name>` subcommand. */
interface Sub {
  /** One usage line. */
  usage: string;
  /** Number of positional arguments. */
  positionals: number;
  /** True when the edit shifts later material, so `--ripple` / `--no-ripple` apply. */
  ripples?: boolean;
  /** Options besides `--why` and `--ripple`/`--no-ripple`. */
  options: Record<string, { type: "string" | "boolean" }>;
  /** Turns parsed arguments into the operation to apply to the project (throws on bad input before anything is written). */
  plan(pos: string[], v: Values, ripple: boolean, a: AiveSdk): (project: Project) => OpResult;
}

const str = (v: Values, key: string): string | undefined => (typeof v[key] === "string" ? (v[key] as string) : undefined);
const time = (a: AiveSdk, v: Values, key: string): number | undefined => {
  const s = str(v, key);
  return s === undefined ? undefined : a.timeline.parseTime(s);
};
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter((x) => x !== "");

const SUBS: Record<string, Sub> = {
  trim: {
    ripples: true,
    usage: "aive cut trim <clip> [--in <t>] [--out <t>] [--no-ripple] [--why <reason>]",
    positionals: 1,
    options: { in: { type: "string" }, out: { type: "string" } },
    plan: (pos, v, ripple, a) => {
      const inT = time(a, v, "in");
      const outT = time(a, v, "out");
      return (p) => a.edit.trim(p, pos[0]!, { ...(inT === undefined ? {} : { in: inT }), ...(outT === undefined ? {} : { out: outT }), ripple });
    },
  },
  split: {
    usage: "aive cut split <clip> <t> [--why <reason>]",
    positionals: 2,
    options: {},
    plan: (pos, _v, _ripple, a) => {
      const t = a.timeline.parseTime(pos[1]!);
      return (p) => a.edit.split(p, pos[0]!, t);
    },
  },
  remove: {
    ripples: true,
    usage: "aive cut remove <clip> [--no-ripple] [--why <reason>]",
    positionals: 1,
    options: {},
    plan: (pos, _v, ripple, a) => (p) => a.edit.remove(p, pos[0]!, { ripple }),
  },
  delete: {
    ripples: true,
    usage: "aive cut delete <a-b> [--track v1,a1] [--no-ripple] [--why <reason>]",
    positionals: 1,
    options: { track: { type: "string" } },
    plan: (pos, v, ripple, a) => {
      const [from, to] = a.timeline.parseRange(pos[0]!);
      const tracks = str(v, "track");
      return (p) => a.edit.deleteRange(p, from, to, { ripple, ...(tracks === undefined ? {} : { tracks: list(tracks) }) });
    },
  },
  move: {
    usage: "aive cut move <clip> (--before <clip> | --after <clip> | --index <n>) [--why <reason>]",
    positionals: 1,
    options: { before: { type: "string" }, after: { type: "string" }, index: { type: "string" } },
    plan: (pos, v, _ripple, a) => {
      const raw = str(v, "index");
      const index = raw === undefined ? undefined : Number(raw);
      if (index !== undefined && !Number.isInteger(index)) {
        throw a.error("USAGE", `--index must be a whole number, got "${raw}".`, "Use 0 for the first position, e.g. `aive cut move c3 --index 0`.");
      }
      const before = str(v, "before");
      const after = str(v, "after");
      return (p) => a.edit.move(p, pos[0]!, { ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }), ...(index === undefined ? {} : { index }) });
    },
  },
  pack: {
    usage: "aive cut pack <track> [--why <reason>]",
    positionals: 1,
    options: {},
    plan: (pos, _v, _ripple, a) => (p) => a.edit.pack(p, pos[0]!),
  },
  rough: {
    usage: "aive cut rough <media> <a-b,c-d,…> [--track v1] [--append] [--why <reason>]",
    positionals: 2,
    options: { track: { type: "string" }, append: { type: "boolean" } },
    plan: (pos, v, _ripple, a) => {
      const ranges = list(pos[1]!).map(a.timeline.parseRange);
      const track = str(v, "track");
      return (p) => a.edit.roughCut(p, { media: pos[0]!, ranges, append: v["append"] === true, ...(track === undefined ? {} : { track }) });
    },
  },
};

/** Multi-line help text of the command. */
const USAGE = [
  ...Object.values(SUBS).map((s) => s.usage),
  "aive cut help",
  "",
  "Times: seconds (90.5) or clock form (1:30.5, 1:02:03.45). Ranges: start-end.",
  "Ripple (close the gap after the edit) follows the setting plugins.cut.ripple; --ripple / --no-ripple override it.",
  "Pass --why <reason> on every edit: it is written to the changelog.",
].join("\n");

const usageError = (a: AiveSdk, message: string, sub?: string): Error =>
  a.error("USAGE", message, `Usage:\n${sub !== undefined && SUBS[sub] ? SUBS[sub].usage : USAGE}`);

/** Parses the arguments of one subcommand. Turns parseArgs failures into AiveError. */
function parseSub(a: AiveSdk, name: string, sub: Sub, args: string[]): { pos: string[]; values: Values } {
  if (!sub.ripples && args.some((a) => a === "--ripple" || a === "--no-ripple")) {
    throw usageError(a, `\`aive cut ${name}\` has no ripple mode, so --ripple / --no-ripple are not accepted (only trim, remove and delete take them).`, name);
  }
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      allowNegative: true,
      options: { why: { type: "string" }, ripple: { type: "boolean" }, ...sub.options },
    });
    if (positionals.length !== sub.positionals) {
      throw usageError(a, `\`aive cut ${name}\` takes ${sub.positionals} argument${sub.positionals === 1 ? "" : "s"}, got ${positionals.length}.`, name);
    }
    return { pos: positionals, values };
  } catch (err) {
    if (err instanceof TypeError && String((err as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS")) {
      throw usageError(a, err.message, name);
    }
    throw err;
  }
}

/** Counts clips on video and audio tracks. */
const clipCount = (p: Project): number => p.tracks.reduce((n, t) => n + (t.kind === "graphics" ? 0 : t.clips.length), 0);

/**
 * Fails with VALIDATION_FAILED when the project file has unsaved manual edits that do not validate, so an
 * invalid hand edit never becomes a version. A file equal to the latest version is not checked again.
 */
async function requireValidManualEdit(a: AiveSdk, dir: string): Promise<void> {
  if (!(await a.project.isDirty(dir))) return;
  const result = await a.project.validate(await a.project.readRaw(dir));
  if (!result.ok) throw a.project.validationError(result.errors, result.warnings);
}

/** Clip ids touched by an edit, and the resulting clip order (by start time) on every track where something changed. */
export interface ClipIds {
  created: string[];
  changed: string[];
  removed: string[];
  /** Track id -> clip ids in timeline order, for the tracks with created, changed or removed clips. */
  order: Record<string, string[]>;
}

/** Compares the clips of two projects by id (video and audio tracks). */
export function clipIdDiff(before: Project, after: Project): ClipIds {
  const index = (p: Project): Map<string, { track: string; clip: Clip }> =>
    new Map(p.tracks.flatMap((t) => (t.kind === "graphics" ? [] : t.clips.map((clip) => [clip.id, { track: t.id, clip }] as const))));
  const [a, b] = [index(before), index(after)];
  const out: ClipIds = { created: [], changed: [], removed: [], order: {} };
  const touched = new Set<string>();
  for (const [id, now] of b) {
    const old = a.get(id);
    if (old === undefined) out.created.push(id);
    else if (old.track !== now.track || JSON.stringify(old.clip) !== JSON.stringify(now.clip)) out.changed.push(id);
    else continue;
    touched.add(now.track);
    if (old !== undefined) touched.add(old.track);
  }
  for (const [id, old] of a) {
    if (!b.has(id)) {
      out.removed.push(id);
      touched.add(old.track);
    }
  }
  for (const t of after.tracks) {
    if (t.kind !== "graphics" && touched.has(t.id)) out.order[t.id] = t.clips.toSorted((x, y) => x.at - y.at).map((c) => c.id);
  }
  return out;
}

/** Runs one edit: save manual edits (when valid), apply, write, save the cut as a version. */
async function runEdit(ctx: PluginContext, apply: (p: Project) => OpResult, why: string | undefined): Promise<CommandResult> {
  const a = ctx.aive;
  const dir = ctx.projectDir;
  if (dir === undefined) {
    throw a.error("PROJECT_NOT_FOUND", "No project is open.", "Run the command from inside a project folder, or create one with `aive new <name>`.");
  }
  // Apply first: a failing op must leave no trace. Only then keep unsaved manual edits as their own version.
  await requireValidManualEdit(a, dir);
  const before = await a.project.read(dir);
  const { project, summary } = apply(before);
  await a.project.saveManualEdit(dir);
  await a.project.write(dir, project);
  const saved = await a.project.saveVersion(dir, { message: summary, ...(why === undefined ? {} : { why }), source: "cli" });
  const version = saved?.n ?? (await a.project.currentVersion(dir))?.n ?? 0;
  const { timelineDuration, formatTime } = a.timeline;
  const data = {
    version,
    changed: saved !== null,
    summary,
    ...(why === undefined ? {} : { why }),
    timelineSeconds: { before: timelineDuration(before), after: timelineDuration(project) },
    clips: { before: clipCount(before), after: clipCount(project) },
    clipIds: clipIdDiff(before, project),
  };
  const text = saved === null ? `No change (still v${version}): ${summary}` : `v${version}: ${summary}`;
  return { data, text: `${text}\nTimeline ${formatTime(data.timelineSeconds.before)} -> ${formatTime(data.timelineSeconds.after)}` };
}

/** The `aive cut` command. */
export const cutCommand: CliCommand = {
  name: "cut",
  summary: "Trim, split, delete ranges, reorder and rough-cut clips (logged, undoable).",
  usage: USAGE,
  async run(args, ctx) {
    const [name, ...rest] = args;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") {
      return { data: { usage: USAGE }, text: USAGE };
    }
    const sub = Object.hasOwn(SUBS, name) ? SUBS[name] : undefined;
    if (!sub) {
      const guess = ctx.aive.suggest.closest(name, [...Object.keys(SUBS), "help"]);
      throw ctx.aive.error("UNKNOWN_SUBCOMMAND", `Unknown cut subcommand "${name}".${guess ? ` Did you mean \`${guess}\`?` : ""}`, `Usage:\n${USAGE}`, { subcommand: name, ...(guess ? { didYouMean: guess } : {}) });
    }
    const { pos, values } = parseSub(ctx.aive, name, sub, rest);
    const ripple = typeof values["ripple"] === "boolean" ? values["ripple"] : ctx.setting("plugins.cut.ripple") !== false;
    const apply = sub.plan(pos, values, ripple, ctx.aive);
    return runEdit(ctx, apply, str(values, "why"));
  },
};

const plugin: AivePlugin = { cli: [cutCommand], validate };
export default plugin;
