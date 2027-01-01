/**
 * Built-in `silence-filler` plugin: finds pauses (audio level) and filler words (transcript) and removes them
 * with ripple edits. `aive silence detect` only lists; `aive silence cut` edits and saves one version.
 * The `import` hook caches each media's silences so later commands are instant.
 *
 * Plugin boundary: at runtime this file uses only `ctx.aive` (the SDK); core is imported for types only.
 */
import { parseArgs } from "node:util";
import type { AivePlugin, AiveSdk, CliCommand, CommandResult, ImportHookMedia, PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaInfo, Project, Transcript } from "../../src/core/types.ts";
import { applyKeep, detectSilences, findFillers, fillerWordsFor, planTimelineCuts, wordsAround, type MediaRanges, type SkippedRange, type TimelineCut } from "./detect.ts";

const PREFIX = "plugins.silence-filler.";
/** At most this many cuts are listed in the text output (the JSON has all of them). */
const LIST_LIMIT = 200;

/** A number setting, or `fallback` when unset or not a number. */
function num(ctx: PluginContext, key: string, fallback: number): number {
  const v = ctx.setting(PREFIX + key);
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/** The plugin's settings with defaults. */
function settings(ctx: PluginContext): { minSilence: number; noiseDb: number; pad: number; fillerPad: number; fillers: string[] } {
  const f = ctx.setting(`${PREFIX}fillers`);
  return {
    minSilence: num(ctx, "minSilence", 0.7),
    noiseDb: num(ctx, "noiseDb", -35),
    pad: num(ctx, "pad", 0.15),
    fillerPad: num(ctx, "fillerPad", 0.05),
    /** Override list; empty = the built-in list for the transcript language. */
    fillers: Array.isArray(f) && f.every((x) => typeof x === "string") ? (f as string[]) : [],
  };
}

// ---------------------------------------------------------------------------
// import hook

/** Computes and caches the silences of a freshly imported media file; never fails the import. */
export async function importHook(media: ImportHookMedia, ctx: PluginContext): Promise<void> {
  const info = media.ref.info;
  if (info === undefined || !info.hasAudio) return;
  const { noiseDb, minSilence } = settings(ctx);
  try {
    await detectSilences(ctx, { id: media.id, file: media.file, projectDir: media.projectDir, info }, { noiseDb, minSilence });
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    ctx.aive.log(`warning: could not detect silences of ${media.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = [
  'aive silence detect [--min <s>] [--noise <dB>] [--pad <s>] [--fillers] [--only silence|fillers] [--keep <a-b,…>] [--tracks <v1,a1,…>] [--no-ripple]',
  'aive silence cut    [same options] [--dry-run] --why "<reason>"',
  "aive silence help",
  "",
  "detect lists what would be removed (timeline times, one cut per line), the total, and which tracks change; cut removes it as one version.",
  "Use the same options for detect and cut (especially --pad, --keep and --tracks) so the totals match.",
  "Pauses: audio below --noise dB (default -35) for at least --min seconds (default 0.7); --pad seconds of each pause stay on both sides (default 0.15).",
  "--fillers also removes filler words of the transcript's language (English: um, uh, uhm, erm, hmm, ah; German: äh, ähm, öhm, hm; override with the setting plugins.silence-filler.fillers). It only finds what the transcript contains: `aive transcript` first.",
  "--keep a-b,c-d: timeline ranges that are never cut (pauses are shortened around them, filler words touching them stay).",
  "--tracks: the tracks that are cut and rippled, and whose media are searched. Default: the media on video tracks are searched (audio-only projects: those on audio tracks); cut and rippled are every video track, audio tracks that hold the cut media, and graphics tracks (their items shift); other audio tracks (e.g. music) stay as they are.",
  "Defaults come from the plugin settings (`aive settings list`).",
].join("\n");

/** Parsed command line of `detect` / `cut`. */
interface Options {
  minSilence: number;
  noiseDb: number;
  pad: number;
  silences: boolean;
  fillers: boolean;
  dryRun: boolean;
  ripple: boolean;
  /** Timeline ranges never cut. */
  keep: [number, number][];
  /** Explicit track ids, or undefined for the default scope. */
  tracks?: string[];
  why?: string;
}

const usageError = (a: AiveSdk, message: string): Error => a.error("USAGE", message, `Usage:\n${USAGE}`);
const list = (s: string): string[] => s.split(",").map((x) => x.trim()).filter((x) => x !== "");

/** Parses and validates the options of `detect` / `cut`; flags override the settings. */
function parseOptions(ctx: PluginContext, args: string[], cut: boolean): Options {
  const a = ctx.aive;
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: false,
      allowNegative: true,
      options: {
        min: { type: "string" },
        noise: { type: "string" },
        pad: { type: "string" },
        fillers: { type: "boolean" },
        only: { type: "string" },
        keep: { type: "string" },
        tracks: { type: "string" },
        ripple: { type: "boolean" },
        "dry-run": { type: "boolean" },
        why: { type: "string" },
      },
    });
    values = parsed.values;
  } catch (err) {
    if (err instanceof TypeError && String((err as { code?: unknown }).code ?? "").startsWith("ERR_PARSE_ARGS")) throw usageError(a, err.message);
    throw err;
  }
  const s = settings(ctx);
  const number = (key: string, fallback: number, lo: number, hi: number, unit: string): number => {
    const raw = values[key];
    if (typeof raw !== "string") return fallback;
    const n = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(n) || n < lo || n > hi) throw usageError(a, `--${key} must be a number from ${lo} to ${hi} ${unit}, got "${raw}".`);
    return n;
  };
  const only = values["only"];
  if (only !== undefined && only !== "silence" && only !== "fillers") {
    throw usageError(a, `--only must be "silence" or "fillers", got "${String(only)}".${typeof only === "string" ? a.suggest.didYouMean(only, ["silence", "fillers"]) : ""}`);
  }
  if (only === "silence" && values["fillers"] === true) throw usageError(a, "--only silence and --fillers contradict each other.");
  if (!cut && (values["dry-run"] !== undefined || values["why"] !== undefined)) {
    throw usageError(a, "`aive silence detect` only lists cuts: --dry-run and --why belong to `aive silence cut`.");
  }
  const why = values["why"];
  if (cut && values["dry-run"] !== true && (typeof why !== "string" || why.trim() === "")) {
    throw a.error("USAGE", "`aive silence cut` needs --why <reason>: every edit is logged with what and why.", `Example: aive silence cut --why "tighten the interview"\n\nUsage:\n${USAGE}`);
  }
  const keep = typeof values["keep"] === "string" ? list(values["keep"]).map((r) => a.timeline.parseRange(r)) : [];
  const tracks = typeof values["tracks"] === "string" ? list(values["tracks"]) : undefined;
  if (tracks !== undefined && tracks.length === 0) throw usageError(a, "--tracks needs at least one track id, e.g. --tracks v1,a1.");
  return {
    minSilence: number("min", s.minSilence, 0.2, 10, "seconds"),
    noiseDb: number("noise", s.noiseDb, -80, -10, "dB"),
    pad: number("pad", s.pad, 0, 1, "seconds"),
    silences: only !== "fillers",
    fillers: only === "fillers" || values["fillers"] === true,
    dryRun: values["dry-run"] === true,
    ripple: values["ripple"] !== false,
    keep,
    ...(tracks === undefined ? {} : { tracks }),
    ...(typeof why === "string" && why.trim() !== "" ? { why: why.trim() } : {}),
  };
}

/** What was found on the timeline, before anything is applied. */
interface Analysis {
  cuts: TimelineCut[];
  /** Detected ranges not cut because every clip showing them is silent (muted or volume 0). */
  skipped: SkippedRange[];
  /** Media ids whose fillers were wanted but that have no transcript. */
  noTranscript: string[];
  /** Media whose transcript language has no built-in filler list and no override. */
  noFillerList: { media: string; language: string }[];
  /** Filler words in the transcripts of the media on the timeline, wherever they are (also outside the edit). */
  fillersInSource: number;
  /** Pauses found (of at least --min), before padding and muting. */
  silencesFound: number;
  /** Cuts changed or dropped by --keep. */
  keptAffected: number;
}

/**
 * The media whose pauses and filler words are looked for: those on the `--tracks` given, else those on video tracks
 * (that is where the speaker is; a music bed on an audio track must not decide where the talk is cut), else, for
 * audio-only projects, those on audio tracks. In first-use order.
 */
function sourceMedia(project: Project, tracks: string[] | undefined): string[] {
  const clipTracks = project.tracks.flatMap((t) => (t.kind === "graphics" ? [] : [t]));
  const chosen = tracks !== undefined ? clipTracks.filter((t) => tracks.includes(t.id)) : clipTracks.some((t) => t.kind === "video" && t.clips.length > 0) ? clipTracks.filter((t) => t.kind === "video") : clipTracks;
  return [...new Set(chosen.flatMap((t) => t.clips.map((c) => c.media)))];
}

/** Detects silences and fillers of every media on the timeline and maps them to timeline cuts. */
async function analyse(ctx: PluginContext, project: Project, dir: string, opts: Options): Promise<Analysis> {
  const a = ctx.aive;
  const { fillers: override, fillerPad } = settings(ctx);
  const perMedia: MediaRanges[] = [];
  const noTranscript: string[] = [];
  const noFillerList: { media: string; language: string }[] = [];
  let silencesFound = 0;
  let fillersInSource = 0;
  for (const id of sourceMedia(project, opts.tracks)) {
    const ref = project.media[id];
    const info: MediaInfo | undefined = ref?.info;
    if (ref === undefined || info === undefined || !info.hasAudio) continue;
    const stored = await a.analysis.readLatestAnalysis<Transcript>(dir, id, "transcript", info.fingerprint);
    const transcript = stored?.data ?? null;
    if (opts.silences) {
      const file = a.media.resolvePath(dir, ref, "source");
      const found = await detectSilences(ctx, { id, file, projectDir: dir, info }, { noiseDb: opts.noiseDb, minSilence: opts.minSilence });
      silencesFound += found.length;
      perMedia.push({
        mediaId: id,
        kind: "silence",
        ranges: found.map((s) => ({ ...s, ...(transcript === null ? {} : { text: wordsAround(transcript, s.t0, s.t1) }) })),
        ...(transcript === null ? {} : { words: transcript.words }),
      });
    }
    if (opts.fillers) {
      if (transcript === null) {
        noTranscript.push(id);
        continue;
      }
      const { words, source } = fillerWordsFor(transcript.language, override);
      if (source === "none") noFillerList.push({ media: id, language: transcript.language });
      else {
        const found = findFillers(transcript, words);
        fillersInSource += found.reduce((n, f) => n + f.words, 0);
        perMedia.push({ mediaId: id, kind: "filler", ranges: found.map((f) => ({ t0: f.t0, t1: f.t1, text: `"${f.text}"`, words: f.words, bounds: f.bounds })) });
      }
    }
  }
  const planned = planTimelineCuts(ctx, project, perMedia, { pad: opts.pad, minSilence: opts.minSilence, fillerPad });
  const kept = applyKeep(planned.cuts, opts.keep, project.output.fps);
  return { cuts: kept.cuts, skipped: planned.skipped, noTranscript, noFillerList, fillersInSource, silencesFound, keptAffected: kept.affected };
}

/** How the edit changes each track, for the user to read before cutting. */
interface TrackReport {
  /** Tracks holding the cut media that change. */
  cut: string[];
  /** Other tracks that change: clips shortened or moved, graphics items shifted. */
  also: { track: string; kind: "video" | "audio" | "graphics"; affected: number }[];
  /** Tracks with clips that are left as they are. */
  untouched: string[];
}

/** The tracks to edit: `--tracks`, else every video and graphics track and the audio tracks that hold a cut media. */
function scopeTracks(project: Project, cutMedia: ReadonlySet<string>, override: string[] | undefined): string[] {
  if (override !== undefined) return override;
  return project.tracks.filter((t) => t.kind !== "audio" || t.clips.some((c) => cutMedia.has(c.media))).map((t) => t.id);
}

/** Compares the tracks of two projects (by item id and content) into a {@link TrackReport}. */
function trackReport(before: Project, after: Project, cutMedia: ReadonlySet<string>, scope: readonly string[]): TrackReport {
  const report: TrackReport = { cut: [], also: [], untouched: [] };
  for (const t of before.tracks) {
    const items = (x: Project["tracks"][number] | undefined): { id: string }[] => (x === undefined ? [] : x.kind === "graphics" ? x.items : x.clips);
    const now = new Map(items(after.tracks.find((u) => u.id === t.id)).map((i) => [i.id, JSON.stringify(i)]));
    const was = items(t);
    const affected = was.filter((i) => now.get(i.id) !== JSON.stringify(i)).length; // pieces a split creates belong to their clip
    const holdsCutMedia = t.kind !== "graphics" && t.clips.some((c) => cutMedia.has(c.media));
    if (!scope.includes(t.id)) {
      if (was.length > 0 && t.kind !== "graphics") report.untouched.push(t.id);
    } else if (affected > 0) {
      if (holdsCutMedia) report.cut.push(t.id);
      else report.also.push({ track: t.id, kind: t.kind, affected });
    }
  }
  return report;
}

/** Everything `detect` and `cut` work out: the cuts and the edited copy of the project they lead to. */
interface Plan extends Analysis {
  tracks: TrackReport;
  /** The project with the cuts applied (a copy; null when there is nothing to cut). */
  after: Project | null;
  seconds: { before: number; after: number };
}

/** Analyses the media and applies the cuts to a copy of the project, so totals and track effects are exact. */
async function makePlan(ctx: PluginContext, project: Project, dir: string, opts: Options): Promise<Plan> {
  const a = ctx.aive;
  const ids = project.tracks.map((t) => t.id);
  for (const id of opts.tracks ?? []) {
    if (!ids.includes(id)) throw a.error("TRACK_NOT_FOUND", `No track "${id}" in the project.${a.suggest.didYouMean(id, ids)}`, `Tracks in this project: ${ids.join(", ") || "(none)"}.`, { track: id, tracks: ids });
  }
  const an = await analyse(ctx, project, dir, opts);
  const before = a.timeline.timelineDuration(project);
  if (an.cuts.length === 0) return { ...an, tracks: { cut: [], also: [], untouched: [] }, after: null, seconds: { before, after: before } };
  const cutMedia = new Set(an.cuts.map((c) => c.media));
  const scope = scopeTracks(project, cutMedia, opts.tracks);
  const { project: after } = a.edit.deleteRanges(project, an.cuts.map((c): [number, number] => [c.t0, c.t1]), { ripple: opts.ripple, tracks: scope });
  return { ...an, tracks: trackReport(project, after, cutMedia, scope), after, seconds: { before, after: a.timeline.timelineDuration(after) } };
}

/** Counts and seconds per kind. Filler words are counted by source word, also when a longer pause absorbed them. */
function totals(cuts: TimelineCut[]): { silences: number; silenceSeconds: number; fillers: number; fillerSeconds: number; seconds: number } {
  const len = (c: TimelineCut): number => c.t1 - c.t0;
  const pauses = cuts.filter((c) => c.kind === "silence");
  const fillerCuts = cuts.filter((c) => c.kind === "filler");
  return {
    silences: pauses.length,
    silenceSeconds: pauses.reduce((s, c) => s + len(c), 0),
    fillers: cuts.reduce((n, c) => n + (c.words ?? 0), 0),
    fillerSeconds: fillerCuts.reduce((s, c) => s + len(c), 0),
    seconds: cuts.reduce((s, c) => s + len(c), 0),
  };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const secs = (s: number): string => `${s.toFixed(1)} s`;

/** "Removed 7 pauses (12.4 s) and 3 filler words (1.1 s)". */
function summarise(cuts: TimelineCut[], verb: string): string {
  const t = totals(cuts);
  const parts = [
    ...(t.silences > 0 ? [`${plural(t.silences, "pause", "pauses")} (${secs(t.silenceSeconds)})`] : []),
    ...(t.fillers > 0 ? [`${plural(t.fillers, "filler word", "filler words")} (${t.fillerSeconds > 0 ? secs(t.fillerSeconds) : "inside pauses"})`] : []),
  ];
  return `${verb} ${parts.join(" and ")}`;
}

/** One list line: `1:02.300–1:04.100  1.8 s  silence  …"and that's it" ▸ "so next"…`. */
function cutLine(a: AiveSdk, c: TimelineCut): string {
  const { formatTime } = a.timeline;
  return `${formatTime(c.t0)}–${formatTime(c.t1)}  ${secs(c.t1 - c.t0).padStart(7)}  ${c.kind.padEnd(7)}${c.text === undefined ? "" : `  ${c.text}`}`;
}

/** "Tracks: cuts v1, a1; also shortens v2 (3 clips affected); g1 items shift (2); leaves a2 untouched." */
function describeTracks(r: TrackReport, ripple: boolean): string {
  const parts = [
    ...(r.cut.length > 0 ? [`${ripple ? "cuts and ripples" : "cuts"} ${r.cut.join(", ")}`] : []),
    ...r.also.map((t) => (t.kind === "graphics" ? `${t.track} items ${ripple ? "shift" : "are trimmed"} (${t.affected})` : `also ${ripple ? "shortens" : "cuts"} ${t.track} (${plural(t.affected, "clip", "clips")} affected)`)),
    ...(r.untouched.length > 0 ? [`leaves ${r.untouched.join(", ")} untouched`] : []),
  ];
  return parts.length === 0 ? "" : `Tracks: ${parts.join("; ")}.`;
}

/** Ids of silent clips, shortened for display. */
const clipIds = (ids: string[]): string => (ids.length <= 6 ? ids.join(", ") : `${ids.slice(0, 6).join(", ")} … (+${ids.length - 6})`);

/** Notes that come before and after the list: missing transcript, filler lists, muted clips, --keep, pad. */
function notes(opts: Options, plan: Plan): { head: string[]; tail: string[] } {
  const head: string[] = [];
  const tail: string[] = [];
  if (plan.noTranscript.length > 0) {
    head.push(`Note: no transcript for ${plan.noTranscript.join(", ")}, so its filler words are skipped. Run \`aive transcript\` (or \`aive vision index\`) first, then try again.`);
  }
  for (const n of plan.noFillerList) {
    head.push(`Note: no filler list for language "${n.language}" (${n.media}); set plugins.silence-filler.fillers to the words to remove (\`aive settings list\`). Its filler words are skipped.`);
  }
  if (plan.skipped.length > 0) {
    const pauses = plan.skipped.filter((s) => s.kind === "silence").length;
    const words = plan.skipped.reduce((n, s) => n + (s.kind === "filler" ? (s.words ?? 1) : 0), 0);
    const what = [pauses > 0 ? plural(pauses, "pause", "pauses") : "", words > 0 ? plural(words, "filler word", "filler words") : ""].filter((x) => x !== "").join(" and ");
    tail.push(`Skipped ${what} in muted clips ${clipIds([...new Set(plan.skipped.flatMap((s) => s.clips))])} (muted or volume 0: no sound there to tighten).`);
  }
  const outside = opts.fillers && plan.cuts.length > 0 ? fillersOutsideEdit(plan) : null;
  if (outside !== null) tail.push(`Filler words: ${outside}.`);
  if (plan.keptAffected > 0) tail.push(`--keep protected ${plural(plan.keptAffected, "cut", "cuts")} (shortened, split or skipped).`);
  if (opts.silences && plan.silencesFound > 0 && !plan.cuts.some((c) => c.kind === "silence") && opts.pad >= opts.minSilence / 2) {
    tail.push(`Note: --pad ${opts.pad} keeps ${secs(opts.pad * 2)} of every pause, at least half of --min ${opts.minSilence} s, so the pauses found are too short to cut. Lower --pad or raise --min.`);
  }
  return { head, tail };
}

/** "none in the edit (N in the source, not in the edit)" when filler words exist but none is on the timeline (or all are kept), else null. */
function fillersOutsideEdit(plan: Plan): string | null {
  const inEdit = plan.cuts.reduce((n, c) => n + (c.words ?? 0), 0) + plan.skipped.reduce((n, s) => n + (s.words ?? 0), 0);
  return plan.fillersInSource > 0 && inEdit === 0 && plan.keptAffected === 0 ? `none in the edit (${plan.fillersInSource} in the source, not in the edit)` : null;
}

/** Why nothing is cut, in a few words. */
function nothingBecause(opts: Options, plan: Plan): string {
  const why: string[] = [];
  if (opts.silences) why.push(plan.silencesFound === 0 ? `no pause of ${opts.minSilence} s or more below ${opts.noiseDb} dB` : `none of the ${plan.silencesFound} pauses is left to cut`);
  if (opts.fillers && plan.noTranscript.length === 0 && plan.noFillerList.length === 0) why.push(fillersOutsideEdit(plan) ?? "no filler words in the transcript");
  if (why.length === 0) why.push("there is nothing to look at (see the note above)");
  return why.join(", and ");
}

/** The text of `detect` and `cut --dry-run`: notes, one line per cut, totals, tracks. */
function describe(ctx: PluginContext, plan: Plan, opts: Options, verb: string): string {
  const a = ctx.aive;
  const { formatTime } = a.timeline;
  const { head, tail } = notes(opts, plan);
  const lines = [...head];
  if (plan.cuts.length === 0) {
    lines.push(`Nothing to ${verb === "Would remove" ? "remove" : "cut"}: ${nothingBecause(opts, plan)}.`, ...tail);
    return lines.join("\n");
  }
  lines.push(...plan.cuts.slice(0, LIST_LIMIT).map((c) => cutLine(a, c)));
  if (plan.cuts.length > LIST_LIMIT) lines.push(`… ${plan.cuts.length - LIST_LIMIT} more (use --json for all)`);
  lines.push("", `${summarise(plan.cuts, verb)}; timeline ${formatTime(plan.seconds.before)} -> ${formatTime(plan.seconds.after)}.`);
  const tracks = describeTracks(plan.tracks, opts.ripple);
  if (tracks !== "") lines.push(tracks);
  lines.push(...tail);
  return lines.join("\n");
}

/** Like cut's guard: an unsaved manual edit that does not validate must not be built upon. */
async function requireValidManualEdit(a: AiveSdk, dir: string): Promise<void> {
  if (!(await a.project.isDirty(dir))) return;
  const result = await a.project.validate(await a.project.readRaw(dir));
  if (!result.ok) throw a.project.validationError(result.errors, result.warnings);
}

/** The JSON facts both commands return. */
function planData(plan: Plan): Record<string, unknown> {
  const t = totals(plan.cuts);
  return {
    cuts: plan.cuts,
    count: plan.cuts.length,
    silences: t.silences,
    fillers: t.fillers,
    seconds: Math.round(t.seconds * 1000) / 1000,
    timelineSeconds: plan.seconds,
    tracks: plan.tracks,
    ...(plan.skipped.length > 0 ? { skipped: plan.skipped } : {}),
    ...(plan.keptAffected > 0 ? { keptAffected: plan.keptAffected } : {}),
    ...(plan.noTranscript.length > 0 ? { noTranscript: plan.noTranscript } : {}),
    ...(plan.noFillerList.length > 0 ? { noFillerList: plan.noFillerList } : {}),
  };
}

/** `aive silence detect` (and the listing half of `cut --dry-run`). */
async function runDetect(ctx: PluginContext, opts: Options, dryRun: boolean): Promise<CommandResult> {
  const dir = requireProject(ctx);
  const project = await ctx.aive.project.read(dir);
  const plan = await makePlan(ctx, project, dir, opts);
  return { data: { dryRun, ...planData(plan) }, text: describe(ctx, plan, opts, dryRun ? "Would remove" : "Found") };
}

/** `aive silence cut`: apply, write, one version. */
async function runCut(ctx: PluginContext, opts: Options): Promise<CommandResult> {
  const a = ctx.aive;
  const dir = requireProject(ctx);
  if (opts.dryRun) return runDetect(ctx, opts, true);
  await requireValidManualEdit(a, dir);
  const plan = await makePlan(ctx, await a.project.read(dir), dir, opts);
  if (plan.after === null) {
    const version = (await a.project.currentVersion(dir))?.n ?? 0;
    return { data: { ...planData(plan), changed: false, version }, text: describe(ctx, plan, opts, "Removed") };
  }
  const changed = [...plan.tracks.cut, ...plan.tracks.also.map((t) => t.track)];
  const summary = `${summarise(plan.cuts, "Removed")} on ${changed.join(", ")}${opts.ripple ? "" : " (no ripple)"}`;
  await a.project.saveManualEdit(dir);
  await a.project.write(dir, plan.after);
  const saved = await a.project.saveVersion(dir, { message: summary, ...(opts.why === undefined ? {} : { why: opts.why }), source: "cli" });
  const version = saved?.n ?? (await a.project.currentVersion(dir))?.n ?? 0;
  const { formatTime } = a.timeline;
  const { head, tail } = notes(opts, plan);
  const tracks = describeTracks(plan.tracks, opts.ripple);
  const text = [...head, `v${version}: ${summary}`, `Timeline ${formatTime(plan.seconds.before)} -> ${formatTime(plan.seconds.after)}. Undo with \`aive undo\`.`, ...(tracks === "" ? [] : [tracks]), ...tail].join("\n");
  return { data: { ...planData(plan), changed: saved !== null, version, summary, ...(opts.why === undefined ? {} : { why: opts.why }) }, text };
}

/** The open project's folder, or PROJECT_NOT_FOUND. */
function requireProject(ctx: PluginContext): string {
  if (ctx.projectDir === undefined) {
    throw ctx.aive.error("PROJECT_NOT_FOUND", "No project is open.", "Run the command from inside a project folder, or create one with `aive new <name>`.");
  }
  return ctx.projectDir;
}

const SUBCOMMANDS = ["detect", "cut", "help"];

/** The `aive silence` command. */
export const silenceCommand: CliCommand = {
  name: "silence",
  summary: "Find and cut pauses and filler words (detect, cut).",
  usage: USAGE,
  async run(args, ctx) {
    const [name, ...rest] = args;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") return { data: { usage: USAGE }, text: USAGE };
    if (name === "detect") return runDetect(ctx, parseOptions(ctx, rest, false), false);
    if (name === "cut") return runCut(ctx, parseOptions(ctx, rest, true));
    const guess = ctx.aive.suggest.closest(name, SUBCOMMANDS);
    throw ctx.aive.error("UNKNOWN_SUBCOMMAND", `Unknown silence subcommand "${name}".${guess ? ` Did you mean \`${guess}\`?` : ""}`, `Usage:\n${USAGE}`, { subcommand: name, ...(guess ? { didYouMean: guess } : {}) });
  },
};

const plugin: AivePlugin = { cli: [silenceCommand], import: importHook };
export default plugin;
