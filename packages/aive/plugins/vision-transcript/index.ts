/**
 * Built-in `vision-transcript` plugin: the index of every imported media file (shots, thumbnails, index sheets,
 * word-timestamped transcript) and the text timeline Claude reads. `aive vision index|describe|status|show`, plus an
 * `import` hook that indexes automatically (SPEC §3.5, §5.2).
 *
 * Index = data + images + text: the CLI makes the data and the sheets; the vision subagent looks at the sheets and writes
 * descriptions back (`aive vision describe`); everyone else reads `timeline.md` (`aive vision show`). All times here are
 * SOURCE seconds (the media file's own clock), never timeline time.
 *
 * Plugin boundary: at runtime this file uses only `ctx.aive` (the SDK); core is imported for types only.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { AivePlugin, AiveSdk, CliCommand, CommandResult, ImportHookMedia, PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaRef, Project } from "../../src/core/types.ts";
import { describeShots, indexMedia, loadIndex, readSettings, viewTimeline, type DescribeTarget, type IndexMedia, type IndexResult, type TimelineFilter } from "./indexer.ts";
import { findMedia as findMediaIn, openProject as openProjectIn, parse as parseIn, usageError as usageErrorIn } from "./common.ts";
import { lockText, readLock } from "./lock.ts";
import { runFind, runTimelineView } from "./find.ts";
import { runVerify, runZoom } from "./look.ts";
import { transcriptCommand } from "./transcript-cmd.ts";
import { attachDescriptions, clock, planPasses, sheetRange, shotListText, thousands, type IndexSheet } from "./timeline.ts";

// ---------------------------------------------------------------------------
// import hook

/**
 * Indexes a freshly imported media file. Cached work is reused. A failing transcription does not stop the index (the
 * pictures, sheets and timeline are made, and the reason is written into `timeline.md`), but it is thrown afterwards as
 * TRANSCRIBE_FAILED so the import reports it (`import --json` lists it under `hooks`); the import itself stays.
 * @throws AiveError TRANSCRIBE_FAILED, or what the scan throws.
 */
export async function importHook(media: ImportHookMedia, ctx: PluginContext): Promise<void> {
  const r = await indexMedia(ctx, media, {});
  if (r.transcriptError !== undefined) {
    throw ctx.aive.error(
      "TRANSCRIBE_FAILED",
      `The transcript of ${media.id} could not be made: ${r.transcriptError}`,
      "Install the model (`node scripts/fetch-models.mjs --models <name>`; `aive doctor` checks it) or pick an installed one with `aive settings set transcript.model <name>`; or turn transcription off with `aive settings set transcript.enabled false`. Then run `aive vision index " + media.id + "`.",
      { media: media.id, reason: r.transcriptError },
    );
  }
}

// ---------------------------------------------------------------------------
// helpers

const USAGE = [
  "aive vision index [<media>… | --all] [--force] [--wait]",
  'aive vision describe <media> <#shot | a-b> "<what the picture shows>" [--by <name>]',
  "aive vision describe <media> --from-file <descriptions.json>",
  "aive vision status [<media>…]",
  "aive vision show <media>",
  "aive vision zoom <media> <a-b> [--fps N] [--max-tokens N]",
  "aive vision verify [<t1,t2,…> | <a-b>@<fps> | --cuts] [--page N] [--max-tokens N]",
  'aive vision find "<text>" [--media m1] [--limit N]',
  "aive vision timeline [--range a-b]",
  "aive vision help",
  "",
  "index: shots, thumbnails, transcript (when transcript.enabled), index sheets and timeline.md; cached, --force recomputes. Runs automatically at import. Without a media it indexes all of them. One run per media at a time: while another process indexes it, this says \"indexing in progress (transcript 40%)\" and stops (--wait waits for it instead); `status` shows it as running.",
  "describe: the vision subagent writes what it sees back, by shot number or by a source time range (it attaches to the shot it overlaps most). --from-file takes a JSON array of { \"shot\": 3, \"text\": \"…\" } or { \"t0\": 65, \"t1\": 95, \"text\": \"…\" } for batch writes.",
  "status: what exists per media (transcript, shots, sheets, described shots) and whether an index is running (stage, %).",
  "show: prints timeline.md (per shot: source time range, sheet cells, Picture, Said) and the paths of the index sheets to look at. --range a-b (source time) or --shots 3-4 shows only those shots; the header gives the text's token estimate.",
  "zoom: source frames at a higher rate (--fps 1-10, default vision.zoomFps) over a SOURCE time range as contact sheets under the media's analysis folder (zoom/); the rate is lowered to fit --max-tokens (default vision.tokenBudget) and the output says so.",
  "verify: frames of the EDITED timeline as the render shows them, as contact sheets under .aive/vision/_verify/, labelled in TIMELINE time with clip ids. Default --cuts: one row per cut between clips [1 s before, last frame before, first frame after, 1 s after]; paged by the token budget (--page N). Or times `14.7,30` or a range `10-20@2`.",
  "find: the part of the footage matching the words in shot descriptions (pictures) and the transcript (speech), ranked (words like the, at, my, der are ignored; places with more of your words rank first, at least half must match; numbers match as digits or words, `30%` as `thirty percent`); each candidate has its SOURCE range, where it is in the edit (TIMELINE ranges) and the `aive cut delete` that removes it.",
  "timeline: the edited project as text, in TIMELINE time: per clip its range, media and source range, the descriptions and the words inside it. Read this to describe the video after edits. --range a-b limits it (timeline time).",
  "Two time spaces: SOURCE time is the media file's own clock (index, describe, zoom, show); TIMELINE time is the edited result (verify, timeline, cut). Outputs say which.",
  "Times are m:ss.s or seconds. Add --json for machine-readable output.",
].join("\n");

const usageError = (a: AiveSdk, message: string): Error => usageErrorIn(a, message, USAGE);
const parse = <T extends Record<string, { type: "string" | "boolean" }>>(a: AiveSdk, args: string[], options: T): ReturnType<typeof parseIn<T>> => parseIn(a, args, options, USAGE);
const openProject = openProjectIn;
const findMedia = findMediaIn;

/** What a hook would receive for a media of the project: decode path and proxy (when there is one). */
function mediaOf(a: AiveSdk, dir: string, id: string, ref: MediaRef): IndexMedia {
  const file = a.media.resolvePath(dir, ref, "source");
  const proxyFile = ref.proxy === undefined ? file : a.media.resolvePath(dir, ref, "proxy");
  return { id, file, ref, projectDir: dir, ...(proxyFile === file ? {} : { proxy: proxyFile }) };
}

/** Parses a describe target: `#3` or `3` is a shot number, `a-b` a source time range. */
function parseTarget(a: AiveSdk, raw: string): DescribeTarget {
  if (/^#?\d+$/.test(raw)) return Number(raw.replace("#", ""));
  try {
    return a.timeline.parseRange(raw);
  } catch {
    throw usageError(a, `"${raw}" is neither a shot (#3) nor a source time range (1:05-1:35).`);
  }
}

/** Sheets as data: path, source time range (to the end of the last covered shot), shots covered, tokens and every cell (time, label, shot). */
function sheetData(sheets: readonly IndexSheet[], shots: readonly { n: number; t0: number; t1: number }[]): { path: string; t0: number; t1: number; shots: number[]; tokens: number; width: number; height: number; cells: { t: number; label: string; shot: number }[] }[] {
  return sheets.map((sh) => ({
    path: sh.path,
    ...sheetRange(sh, shots),
    shots: sh.shots,
    tokens: sh.tokens,
    width: sh.width,
    height: sh.height,
    cells: sh.cells.map((c, i) => ({ t: c.t, label: c.label, shot: sh.cellShots[i]! })),
  }));
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------
// subcommands

/** `aive vision index`. */
async function runIndex(args: string[], ctx: PluginContext): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { all: { type: "boolean" }, force: { type: "boolean" }, wait: { type: "boolean" } });
  if (values.all === true && positionals.length > 0) throw usageError(a, "Give media or --all, not both.");
  const { dir, project } = await openProject(ctx);
  const ids = values.all === true || positionals.length === 0 ? Object.keys(project.media) : [...new Set(positionals.map((p) => findMedia(a, project, p)))];
  if (ids.length === 0) throw a.error("NO_MEDIA", "The project has no media to index.", "Import a file first with `aive import <file>`.");
  const results: (IndexResult & { sheetList: ReturnType<typeof sheetData> })[] = [];
  const text: string[] = [];
  for (const id of ids) {
    const r = await indexMedia(ctx, mediaOf(a, dir, id, project.media[id]!), { force: values.force === true, wait: values.wait === true });
    results.push({ ...r, sheetList: sheetData(r.sheets, r.shots) });
    text.push(...indexText(r));
  }
  const data = {
    media: results.map((r) => ({
      media: r.media,
      file: r.name,
      duration: r.duration,
      timeSpace: "source",
      shots: r.shots.map((s) => ({ n: s.n, t0: s.t0, t1: s.t1 })),
      words: r.transcript?.words ?? 0,
      transcript: r.transcript,
      ...(r.transcriptError === undefined ? {} : { transcriptError: r.transcriptError }),
      sheets: r.sheetList,
      tokens: r.tokens,
      passes: r.passes,
      tokenBudget: r.tokenBudget,
      timeline: r.timeline,
      warnings: r.warnings,
    })),
  };
  return { data, text: text.join("\n") };
}

/** Human text of one {@link IndexResult}. */
function indexText(r: IndexResult): string[] {
  const words = r.transcript === null ? "no transcript" : `${plural(r.transcript.words, "word")} (${r.transcript.model}, ${r.transcript.language})`;
  const passText = r.sheets.length === 0 ? "" : ` · ${plural(r.passes.length, "pass")} at ${thousands(r.tokenBudget)} tokens`;
  const lines = [
    `${r.media}  ${r.name}  ${clock(r.duration)} (source time)`,
    `  ${plural(r.shots.length, "shot")} · ${words} · ${plural(r.sheets.length, "sheet")} (~${thousands(r.tokens)} tokens)${passText}`,
    `  timeline: ${r.timeline}`,
    ...sheetData(r.sheets, r.shots).map((s, i) => `  sheet ${i + 1}: ${s.path}  (source ${clock(s.t0)}–${clock(s.t1)}, shots ${shotListText(s.shots)}, ~${thousands(s.tokens)} tokens)`),
    ...r.warnings.map((w) => `  warning: ${w}`),
  ];
  return lines;
}

/** One item of `--from-file`. */
interface FileItem {
  shot?: unknown;
  t0?: unknown;
  t1?: unknown;
  text?: unknown;
  by?: unknown;
}

/** `aive vision describe`. */
async function runDescribe(args: string[], ctx: PluginContext): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { "from-file": { type: "string" }, by: { type: "string" } });
  const file = values["from-file"];
  const { dir, project } = await openProject(ctx);
  if (positionals.length === 0) throw usageError(a, "`aive vision describe` needs a media.");
  const id = findMedia(a, project, positionals[0]!);
  const media = { id, ref: project.media[id]!, projectDir: dir };
  let items: { target: DescribeTarget; text: string; by?: string }[];
  if (typeof file === "string") {
    if (positionals.length !== 1) throw usageError(a, "With --from-file give only the media.");
    items = await readItems(ctx, file);
  } else {
    if (positionals.length !== 3) throw usageError(a, "`aive vision describe` takes <media> <#shot | a-b> \"<text>\" (or <media> --from-file <json>).");
    items = [{ target: parseTarget(a, positionals[1]!), text: positionals[2]! }];
  }
  // One call checks every item (each with its own author) and writes once.
  const r = await describeShots(ctx, media, items, typeof values.by === "string" && values.by !== "" ? values.by : "claude");
  const text = [
    ...r.described.map((d) => `${id} #${d.shot} (source ${clock(d.t0)}–${clock(d.t1)}): ${d.text}`),
    `${r.describedShots}/${r.shots} shots of ${id} are described. Timeline: ${r.timeline}`,
  ].join("\n");
  return { data: { media: id, timeSpace: "source", described: r.described, describedShots: r.describedShots, shots: r.shots, timeline: r.timeline }, text };
}

/** Reads and checks a `--from-file` JSON array. */
async function readItems(ctx: PluginContext, file: string): Promise<{ target: DescribeTarget; text: string; by?: string }[]> {
  const a = ctx.aive;
  let doc: unknown;
  try {
    doc = JSON.parse(await readFile(path.resolve(file), "utf8"));
  } catch (err) {
    throw a.error("BAD_DESCRIPTIONS_FILE", `Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`, 'Write a JSON array such as [{ "shot": 3, "text": "a person looking at a phone" }].');
  }
  if (!Array.isArray(doc) || doc.length === 0) throw a.error("BAD_DESCRIPTIONS_FILE", `${file} must hold a non-empty JSON array.`, 'Each item is { "shot": 3, "text": "…" } or { "t0": 65, "t1": 95, "text": "…" }.');
  const time = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" ? a.timeline.parseTime(v) : Number.NaN);
  return (doc as FileItem[]).map((it, i) => {
    const where = `${file}, item ${i + 1}`;
    if (typeof it !== "object" || it === null || typeof it.text !== "string") throw a.error("BAD_DESCRIPTIONS_FILE", `${where} needs a "text" string.`, 'Each item is { "shot": 3, "text": "…" } or { "t0": 65, "t1": 95, "text": "…" }.');
    let target: DescribeTarget;
    if (typeof it.shot === "number" && Number.isInteger(it.shot)) target = it.shot;
    else {
      const [t0, t1] = [time(it.t0), time(it.t1)];
      if (!Number.isFinite(t0) || !Number.isFinite(t1)) throw a.error("BAD_DESCRIPTIONS_FILE", `${where} needs "shot" (a number) or "t0" and "t1" (source seconds).`, 'Each item is { "shot": 3, "text": "…" } or { "t0": 65, "t1": 95, "text": "…" }.');
      target = [t0, t1];
    }
    return { target, text: it.text, ...(typeof it.by === "string" && it.by !== "" ? { by: it.by } : {}) };
  });
}

/** `aive vision status`. */
async function runStatus(args: string[], ctx: PluginContext): Promise<CommandResult> {
  const a = ctx.aive;
  const { positionals } = parse(a, args, {});
  const { dir, project } = await openProject(ctx);
  const ids = positionals.length === 0 ? Object.keys(project.media) : [...new Set(positionals.map((p) => findMedia(a, project, p)))];
  const states = await a.analysis.analysisStatus(dir, project, ["transcript", "shots", "sheets"]);
  const wanted = readSettings(ctx);
  const media = [];
  const text: string[] = [];
  for (const id of ids) {
    const ref = project.media[id]!;
    const info = ref.info;
    const state = (kind: string): "fresh" | "stale" | "missing" => states.find((s) => s.media === id && s.kind === kind)?.state ?? "missing";
    const stored = info === undefined ? null : await loadIndex(ctx, dir, id, info);
    const t = stored?.transcript ?? null;
    const transcript = {
      state: state("transcript"),
      ...(t === null ? {} : { model: t.model, language: t.language, words: t.words.length }),
      ...(t !== null && t.model !== wanted.model && wanted.transcriptEnabled ? { wanted: wanted.model } : {}),
    };
    const shots = stored?.shots ?? [];
    const sheetTokens = stored?.sheets.reduce((n, s) => n + s.tokens, 0) ?? 0;
    const described = stored === null ? 0 : attachDescriptions(shots, stored.descriptions).size;
    const lock = await readLock(a.analysis.analysisDir(dir, id));
    const entry = {
      indexing: lock === null ? null : { stage: lock.stage, progress: lock.progress, pid: lock.pid, startedAt: lock.startedAt },
      media: id,
      file: path.basename(ref.path),
      duration: info?.duration ?? null,
      transcript,
      shots: { state: state("shots"), count: shots.length },
      sheets: { state: state("sheets"), count: stored?.sheets.length ?? 0, tokens: sheetTokens, passes: planPasses(stored?.sheets ?? [], wanted.tokenBudget).length },
      described: { done: described, total: shots.length },
    };
    media.push(entry);
    const tText = t === null ? `${transcript.state}` : `${transcript.state} · ${t.model}, ${t.language}, ${plural(t.words.length, "word")}${transcript.wanted === undefined ? "" : ` (setting is ${transcript.wanted}: \`aive vision index ${id} --force\` redoes it)`}`;
    text.push(
      `${id}  ${entry.file}${info === undefined ? "" : `  ${clock(info.duration)} (source time)`}`,
      ...(lock === null ? [] : [`  index: running (${lockText(lock)}); wait for it (poll \`aive vision status ${id}\`), do not start another`]),
      `  transcript: ${tText}`,
      `  shots: ${entry.shots.state}${shots.length > 0 ? ` · ${shots.length}` : ""} · sheets: ${entry.sheets.state}${entry.sheets.count > 0 ? ` · ${entry.sheets.count} (~${thousands(sheetTokens)} tokens)` : ""} · described ${described}/${shots.length}`,
    );
  }
  return { data: { media }, text: text.length === 0 ? "No media in the project." : text.join("\n") };
}

/** Parses `3-4` (or `3`) into shot numbers. */
function parseShots(a: AiveSdk, raw: string): [number, number] {
  const m = /^#?(\d+)(?:-#?(\d+))?$/.exec(raw);
  if (m === null || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < Number(m[1]))) throw usageError(a, `--shots must be a shot number or a range like 3-4, got "${raw}".`);
  return [Number(m[1]), Number(m[2] ?? m[1])];
}

/** `aive vision show`. */
async function runShow(args: string[], ctx: PluginContext): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { range: { type: "string" }, shots: { type: "string" } });
  if (positionals.length !== 1) throw usageError(a, "`aive vision show` takes one media.");
  if (values.range !== undefined && values.shots !== undefined) throw usageError(a, "Give --range or --shots, not both.");
  const { dir, project } = await openProject(ctx);
  const id = findMedia(a, project, positionals[0]!);
  const ref = project.media[id]!;
  const info = ref.info;
  const stored = info === undefined ? null : await loadIndex(ctx, dir, id, info);
  if (stored === null || stored.shots === null) {
    throw a.error("NOT_INDEXED", `${id} is not indexed yet.`, `Run \`aive vision index ${id}\` first.`);
  }
  const filter: TimelineFilter = {
    ...(typeof values.range === "string" ? { range: a.timeline.parseRange(values.range) } : {}),
    ...(typeof values.shots === "string" ? { shots: parseShots(a, values.shots) } : {}),
  };
  const media = { id, ref, projectDir: dir };
  const filtered = filter.range !== undefined || filter.shots !== undefined;
  const view = await viewTimeline(ctx, media, filtered ? filter : undefined);
  if (!filtered) await a.fs.writeAtomic(view.path, view.text); // keep the file current with the transcript and descriptions
  const sheets = sheetData(view.sheets, stored.shots);
  const sheetText = sheets.length === 0 ? [] : ["", "Index sheets (look at these images, source time):", ...sheets.map((s) => `  sheet ${stored.sheets.findIndex((x) => x.path === s.path) + 1}: ${s.path}  (source ${clock(s.t0)}–${clock(s.t1)}, shots ${shotListText(s.shots)}, ~${thousands(s.tokens)} tokens)`)];
  return {
    data: { media: id, timeSpace: "source", timeline: view.path, text: view.text, shots: view.shots, sheets },
    text: [view.text.trimEnd(), ...sheetText].join("\n"),
  };
}

// ---------------------------------------------------------------------------
// command

const SUBS: Record<string, (args: string[], ctx: PluginContext) => Promise<CommandResult>> = {
  index: runIndex,
  describe: runDescribe,
  status: runStatus,
  show: runShow,
  zoom: (args, ctx) => runZoom(args, ctx, USAGE),
  verify: (args, ctx) => runVerify(args, ctx, USAGE),
  find: (args, ctx) => runFind(args, ctx, USAGE),
  timeline: (args, ctx) => runTimelineView(args, ctx, USAGE),
};

/** The usage lines and the explanation of one subcommand, cut out of {@link USAGE}. */
function subUsage(name: string): string {
  const lines = USAGE.split("\n").filter((l) => l.startsWith(`aive vision ${name} `) || l === `aive vision ${name}` || l.startsWith(`${name}: `));
  return lines.join("\n");
}

/** The `aive vision` command. */
export const visionCommand: CliCommand = {
  name: "vision",
  summary: "Index media (shots, sheets, transcript), describe what the pictures show, read the text timeline.",
  usage: USAGE,
  async run(args, ctx) {
    const [name, ...rest] = args;
    if (name === undefined || name === "help" || name === "--help" || name === "-h") return { data: { usage: USAGE }, text: USAGE };
    const sub = Object.hasOwn(SUBS, name) ? SUBS[name] : undefined;
    if (sub !== undefined && rest.some((r) => r === "--help" || r === "-h")) {
      const usage = subUsage(name);
      return { data: { usage }, text: usage };
    }
    if (sub === undefined) {
      const guess = ctx.aive.suggest.closest(name, [...Object.keys(SUBS), "help"]);
      throw ctx.aive.error("UNKNOWN_SUBCOMMAND", `Unknown vision subcommand "${name}".${guess ? ` Did you mean \`${guess}\`?` : ""}`, `Usage:\n${USAGE}`, { subcommand: name, ...(guess ? { didYouMean: guess } : {}) });
    }
    return sub(rest, ctx);
  },
};

const plugin: AivePlugin = { cli: [visionCommand, transcriptCommand], import: importHook };
export default plugin;
