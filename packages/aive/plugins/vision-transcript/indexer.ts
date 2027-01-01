/**
 * The vision index of one media file (SPEC §3.5): data + images + text.
 *
 *  - data: shots and thumbnails (`scan`) and the word-timestamped transcript (`transcribe`), both cached;
 *  - images: index sheets (contact sheets of the thumbnails in time order) under `<analysis>/sheets/index-NNN.png`;
 *  - text: `<analysis>/timeline.md`, per shot its time range, the sheet cells that show it, what the picture shows
 *    (written back by the vision subagent with {@link describeShots}) and what is said.
 *
 * All times are SOURCE seconds. Descriptions are stored by time range (not by shot number), so they stay on the right
 * moments when a re-scan with another `vision.sceneThreshold` changes the shots.
 */
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ImportHookMedia, PluginContext } from "../../src/core/plugin-api.ts";
import type { MediaInfo, Shot, Transcript } from "../../src/core/types.ts";
import { acquireLock, lockText, type HeldLock } from "./lock.ts";
import { scan, type ScanResult, type ScanThumb } from "./scan.ts";
import { attachDescriptions, bestShot, clock, covers, planPasses, renderTimeline, shotEntries, shotListText, type Description, type IndexSheet, type Pass, type ShotEntry, type TimelineInput } from "./timeline.ts";
import { transcribe } from "./transcribe.ts";

/** Version of the sheet layout, part of the cache parameters. */
const SHEETS_VERSION = 2;
/** Sheets of this many pages are rendered per group, so the decoded thumbnails of a huge index never sit in memory all at once. */
const PAGES_PER_GROUP = 16;
/** The plugin's own name (settings and scratch folder). */
export const PLUGIN = "vision-transcript";

/** The media an index is made for (what the `import` hook receives). */
export type IndexMedia = Pick<ImportHookMedia, "id" | "file" | "ref" | "projectDir" | "proxy">;

/** Settings that steer the index, read from core (`vision.*`, `transcript.*`) with safe fallbacks. */
export interface IndexSettings {
  columns: number;
  rows: number;
  grid: string;
  cellWidth: number;
  baseFps: number;
  tokenBudget: number;
  sceneThreshold: number;
  transcriptEnabled: boolean;
  model: string;
  language: string;
  chunkSeconds: number;
  /** Threads for whisper and ffmpeg; undefined = their own defaults. */
  threads: number | undefined;
}

/** Reads the index settings from `ctx` (missing or malformed values fall back to the documented defaults). */
export function readSettings(ctx: PluginContext): IndexSettings {
  const get = (key: string): unknown => {
    try {
      return ctx.setting(key);
    } catch {
      return undefined;
    }
  };
  const num = (key: string, fallback: number): number => {
    const v = get(key);
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  };
  const str = (key: string, fallback: string): string => {
    const v = get(key);
    return typeof v === "string" && v !== "" ? v : fallback;
  };
  let grid = str("vision.grid", "4x4");
  let m = /^([1-8])x([1-8])$/.exec(grid);
  if (m === null) {
    grid = "4x4";
    m = /^(4)x(4)$/.exec(grid);
  }
  const threads = num("plugins.vision-transcript.threads", 0);
  return {
    columns: Number(m![1]),
    rows: Number(m![2]),
    grid,
    cellWidth: Math.round(num("vision.cellWidth", 320)),
    baseFps: num("vision.baseFps", 0.1),
    tokenBudget: num("vision.tokenBudget", 20000),
    sceneThreshold: num("vision.sceneThreshold", 10),
    transcriptEnabled: get("transcript.enabled") !== false,
    model: str("transcript.model", "base"),
    language: str("transcript.language", "auto"),
    chunkSeconds: num("transcript.chunkSeconds", 600),
    threads: threads >= 1 ? Math.floor(threads) : undefined,
  };
}

/** What is stored of a sheet (paths relative to the analysis folder, so the project can move). */
interface StoredSheet {
  file: string;
  width: number;
  height: number;
  cells: { t: number; label: string }[];
  tokens: number;
  shots: number[];
  cellShots: number[];
}

/** What {@link indexMedia} reports. */
export interface IndexResult {
  media: string;
  /** File name of the media. */
  name: string;
  duration: number;
  shots: Shot[];
  sheets: IndexSheet[];
  /** Total image tokens of all sheets. */
  tokens: number;
  /** The sheets grouped into passes that each fit `vision.tokenBudget`. */
  passes: Pass[];
  tokenBudget: number;
  /** Transcript summary, or null when there is none. */
  transcript: { model: string; language: string; words: number } | null;
  /** Why transcription failed, when it did (the picture index is still complete). */
  transcriptError?: string;
  /** Absolute path of `timeline.md`. */
  timeline: string;
  /** Things that went wrong without stopping the index (e.g. transcription failed). */
  warnings: string[];
}

/** Everything stored for one media, read without computing anything. */
export interface StoredIndex {
  /** Null when the media was never indexed; an empty list for media without picture. */
  shots: Shot[] | null;
  sheets: IndexSheet[];
  transcript: Transcript | null;
  /** Why the last transcription failed, if it did. */
  transcriptError: string | undefined;
  descriptions: Description[];
}

const exists = (file: string): Promise<boolean> => access(file).then(() => true, () => false);
const relative = (dir: string, file: string): string => path.relative(dir, file).split(path.sep).join("/");
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Absolute path of `timeline.md` of a media. */
export function timelinePath(ctx: PluginContext, projectDir: string, id: string): string {
  return path.join(ctx.aive.analysis.analysisDir(projectDir, id), "timeline.md");
}

/** Reads shots, sheets, transcript and descriptions as stored for this media (whatever parameters they were made with). */
export async function loadIndex(ctx: PluginContext, projectDir: string, id: string, info: MediaInfo): Promise<StoredIndex> {
  const a = ctx.aive.analysis;
  const dir = a.analysisDir(projectDir, id);
  const shots = (await a.readLatestAnalysis<Shot[]>(projectDir, id, "shots", info.fingerprint))?.data ?? null;
  const stored = (await a.readLatestAnalysis<StoredSheet[]>(projectDir, id, "sheets", info.fingerprint))?.data ?? [];
  const transcript = (await a.readLatestAnalysis<Transcript>(projectDir, id, "transcript", info.fingerprint))?.data ?? null;
  const failure = (await a.readLatestAnalysis<{ reason: string }>(projectDir, id, "transcript-error", info.fingerprint))?.data;
  const descriptions = (await a.readAnalysis<Description[]>(projectDir, id, "descriptions", { fingerprint: info.fingerprint, params: {} })) ?? [];
  const sheets = stored.map((s): IndexSheet => ({ path: path.join(dir, s.file), width: s.width, height: s.height, cells: s.cells, tokens: s.tokens, shots: s.shots, cellShots: s.cellShots }));
  return { shots, sheets, transcript, transcriptError: failure?.reason, descriptions };
}

/** A view on part of the timeline: a source time range, or shot numbers (both ends included). */
export interface TimelineFilter {
  range?: [number, number];
  shots?: [number, number];
}

/** What {@link viewTimeline} returns: the text and the same facts as data. */
export interface TimelineView {
  /** Absolute path of the full `timeline.md`. */
  path: string;
  text: string;
  /** The shots shown. */
  shots: ShotEntry[];
  /** The sheets that show them. */
  sheets: IndexSheet[];
}

/** The input of {@link renderTimeline} for a media from what is stored, optionally cut down to a filter. */
function timelineInput(ctx: PluginContext, media: Pick<IndexMedia, "id" | "ref" | "projectDir">, info: MediaInfo, stored: StoredIndex, filter?: TimelineFilter): TimelineInput {
  const shots = stored.shots ?? [];
  let only: Set<number> | undefined;
  let filterNote: string | undefined;
  if (filter?.range !== undefined || filter?.shots !== undefined) {
    const [a, b] = filter.range ?? filter.shots!;
    only = new Set(shots.filter((s) => (filter.range !== undefined ? s.t0 < b && s.t1 > a : s.n >= a && s.n <= b)).map((s) => s.n));
    if (only.size === 0) {
      const what = filter.range !== undefined ? `source time ${clock(a)}–${clock(b)}` : `shots ${a}-${b}`;
      throw ctx.aive.error("NO_SHOTS_IN_RANGE", `${media.id} has no shots in ${what} (it has ${shots.length} shots, 0:00.0–${clock(info.duration)}).`, `Use \`aive vision show ${media.id}\` without a filter to see all of it.`);
    }
    const what = filter.range !== undefined ? `, source time ${clock(a)}–${clock(b)}` : "";
    filterNote = `Showing shots ${shotListText([...only])} of ${shots.length}${what}`;
  }
  return {
    id: media.id,
    name: path.basename(media.ref.path),
    duration: info.duration,
    projectDir: media.projectDir,
    shots,
    sheets: stored.sheets,
    transcript: stored.transcript,
    transcriptOff: ctx.setting("transcript.enabled") === false,
    ...(stored.transcriptError === undefined ? {} : { transcriptError: stored.transcriptError }),
    descriptions: stored.descriptions,
    ...(only === undefined ? {} : { only }),
    ...(filterNote === undefined ? {} : { filterNote }),
  };
}

/** The timeline text (optionally only a range or some shots) with its shots and sheets as data; nothing is written. */
export async function viewTimeline(ctx: PluginContext, media: Pick<IndexMedia, "id" | "ref" | "projectDir">, filter?: TimelineFilter): Promise<TimelineView> {
  const info = media.ref.info;
  if (info === undefined) throw ctx.aive.error("MEDIA_NOT_IMPORTED", `Media ${media.id} has no probe information.`, "Import the file with `aive import` first.");
  const stored = await loadIndex(ctx, media.projectDir, media.id, info);
  const input = timelineInput(ctx, media, info, stored, filter);
  const shown = new Set(shotEntries(input).map((e) => e.n));
  return {
    path: timelinePath(ctx, media.projectDir, media.id),
    text: renderTimeline(input),
    shots: shotEntries(input),
    sheets: input.only === undefined ? stored.sheets : stored.sheets.filter((x) => x.shots.some((n) => shown.has(n))),
  };
}

/** Regenerates the full `timeline.md` from what is stored and returns its path and text. */
export async function writeTimeline(ctx: PluginContext, media: Pick<IndexMedia, "id" | "ref" | "projectDir">): Promise<{ path: string; text: string }> {
  const view = await viewTimeline(ctx, media);
  await ctx.aive.fs.writeAtomic(view.path, view.text);
  return { path: view.path, text: view.text };
}

/** Index cell label: time and shot number, e.g. `1:05.0 #3`. */
const cellLabel = (thumb: ScanThumb): string => `${clock(thumb.t)} #${thumb.shot}`;

/**
 * Builds the index sheets from the thumbnails in time order (cached by settings, thumbnails and shots). They are rendered
 * in groups of pages into a staging folder, and only when all of them exist do they replace the old ones, so a failure
 * (a damaged thumbnail) leaves the previous sheets as they were. Memory stays small however many thumbnails there are.
 * @throws AiveError THUMBNAIL_DAMAGED
 */
async function buildSheets(ctx: PluginContext, media: IndexMedia, info: MediaInfo, scanned: ScanResult, s: IndexSettings, force: boolean): Promise<IndexSheet[]> {
  const a = ctx.aive;
  const dir = a.analysis.analysisDir(media.projectDir, media.id);
  const name = path.basename(media.ref.path);
  const hash = createHash("sha1").update(JSON.stringify([media.id, name, scanned.thumbs.map((t) => [t.t, t.shot]), scanned.shots.map((x) => [x.t0, x.t1])])).digest("hex").slice(0, 16);
  const key = { fingerprint: info.fingerprint, params: { v: SHEETS_VERSION, grid: s.grid, cellWidth: s.cellWidth, thumbs: hash } };
  const fromStored = (list: StoredSheet[], base: string): IndexSheet[] => list.map((c): IndexSheet => ({ path: path.join(base, c.file), width: c.width, height: c.height, cells: c.cells, tokens: c.tokens, shots: c.shots, cellShots: c.cellShots }));
  if (!force) {
    const cached = await a.analysis.readAnalysis<StoredSheet[]>(media.projectDir, media.id, "sheets", key);
    if (cached !== null) {
      const sheets = fromStored(cached, dir);
      if ((await Promise.all(sheets.map((x) => exists(x.path)))).every(Boolean)) return sheets;
    }
  }
  const sheetsDir = path.join(dir, "sheets");
  const stage = path.join(dir, `sheets.new-${process.pid}`);
  const shotEnd = new Map(scanned.thumbs.map((t) => [t.t, scanned.shots.find((x) => x.n === t.shot)?.t1 ?? t.t]));
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  const perSheet = s.columns * s.rows;
  const perGroup = perSheet * PAGES_PER_GROUP;
  const staged: IndexSheet[] = [];
  try {
    for (let g = 0; g * perGroup < scanned.thumbs.length; g++) {
      const group = scanned.thumbs.slice(g * perGroup, (g + 1) * perGroup);
      const frames = await Promise.all(group.map(async (thumb) => {
        try {
          return { t: thumb.t, label: cellLabel(thumb), image: a.frames.decodePng(await readFile(thumb.path)) };
        } catch (err) {
          throw a.error("THUMBNAIL_DAMAGED", `Cannot read the thumbnail ${thumb.path}: ${errorText(err)}`, `Run \`aive vision index ${media.id} --force\` to make the thumbnails again.`, { path: thumb.path, media: media.id });
        }
      }));
      const partial = path.join(stage, `partial-${g}`);
      const rendered = await a.frames.contactSheets(frames, {
        columns: s.columns,
        rows: s.rows,
        cellWidth: s.cellWidth,
        outDir: partial,
        baseName: "index",
        // The range ends where the last covered shot ends, not at the last thumbnail.
        title: (cells) => `${media.id} (${name}) · source time ${clock(cells[0]!.t)}–${clock(Math.max(cells[cells.length - 1]!.t, shotEnd.get(cells[cells.length - 1]!.t) ?? 0))}`,
      });
      for (const [i, sheet] of rendered.entries()) {
        const final = path.join(stage, `index-${String(staged.length + 1).padStart(3, "0")}.png`);
        await rename(sheet.path, final);
        const cellShots = group.slice(i * perSheet, (i + 1) * perSheet).map((thumb) => thumb.shot);
        staged.push({ ...sheet, path: final, shots: [...new Set(cellShots)], cellShots });
      }
      await rm(partial, { recursive: true, force: true });
    }
    // All rendered: now the old sheets go.
    await a.analysis.deleteAnalysis(media.projectDir, media.id, "sheets");
    await rm(sheetsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rename(stage, sheetsDir);
  } catch (err) {
    await rm(stage, { recursive: true, force: true });
    throw err;
  }
  const sheets = staged.map((x) => ({ ...x, path: path.join(sheetsDir, path.basename(x.path)) }));
  const stored = sheets.map((x): StoredSheet => ({ file: relative(dir, x.path), width: x.width, height: x.height, cells: x.cells, tokens: x.tokens, shots: x.shots, cellShots: x.cellShots }));
  await a.analysis.writeAnalysis(media.projectDir, media.id, "sheets", stored, { ...key, producer: PLUGIN });
  return sheets;
}

/**
 * Moves the stored results of `kinds` aside while `work` recomputes them: a result that work did not write again (it
 * failed, or was cancelled) is put back, so a failed `--force` never loses what was there.
 */
async function keepUntilDone<T>(dir: string, kinds: string[], work: () => Promise<T>): Promise<T> {
  const moved: string[] = [];
  for (const kind of kinds) {
    const file = path.join(dir, `${kind}.json`);
    if (await exists(file)) {
      await rename(file, `${file}.old`);
      moved.push(file);
    }
  }
  try {
    return await work();
  } finally {
    for (const file of moved) {
      if (await exists(file)) await rm(`${file}.old`, { force: true });
      else await rename(`${file}.old`, file);
    }
  }
}

/**
 * Indexes one media file: shots and thumbnails, transcript (when `transcript.enabled`), index sheets and `timeline.md`.
 * Everything is cached (`force` recomputes scan, transcript and sheets; the old results stay until the new ones exist);
 * descriptions are never touched. A transcription that fails (no model, say) does not stop the index: the reason is kept
 * (it shows in `timeline.md` and as `transcriptError`). Media without picture get an empty shot list and their transcript.
 * Honours `signal` (default `ctx.signal`).
 *
 * One run at a time per media: the run holds `index.lock` in the analysis folder (pid, stage, progress; see lock.ts).
 * When another live process holds it, this throws INDEX_RUNNING ("indexing in progress (transcript 40%)") instead of
 * starting a second whisper run; with `wait` it polls every `pollMs` (default 1 s) until that run is done and then
 * carries on (nearly everything is cached by then).
 * @throws AiveError from the scan (SCAN_*, FFMPEG_*), THUMBNAIL_DAMAGED, INDEX_RUNNING, or when cancelled.
 */
export async function indexMedia(ctx: PluginContext, media: IndexMedia, opts: { force?: boolean; signal?: AbortSignal; wait?: boolean; pollMs?: number } = {}): Promise<IndexResult> {
  const a = ctx.aive;
  const lock = await claimIndex(ctx, media, opts);
  // Progress of the scan and the transcription goes to the lock file as well, so `vision status` can show it.
  const tracked: PluginContext = {
    ...ctx,
    aive: {
      ...a,
      progress: (label, fraction) => {
        a.progress(label, fraction);
        if (label.startsWith("scan ")) lock.set("pictures", fraction);
        else if (label.startsWith("transcribe ")) lock.set("transcript", fraction);
      },
    },
  };
  try {
    return await indexLocked(tracked, media, opts, lock);
  } finally {
    await lock.release();
  }
}

/** Takes the media's index lock, or says (or waits) when another run holds it. */
async function claimIndex(ctx: PluginContext, media: IndexMedia, opts: { signal?: AbortSignal; wait?: boolean; pollMs?: number }): Promise<HeldLock> {
  const a = ctx.aive;
  const dir = a.analysis.analysisDir(media.projectDir, media.id);
  const signal = opts.signal ?? ctx.signal;
  let told = 0;
  for (;;) {
    const got = await acquireLock(dir);
    if ("held" in got) return got.held;
    const { busy } = got;
    const what = `indexing in progress (${lockText(busy)})`;
    if (opts.wait !== true) {
      throw a.error("INDEX_RUNNING", `${media.id}: ${what}${busy.pid > 0 ? `, started ${busy.startedAt} by process ${busy.pid}` : ""}.`,
        `Do not start a second one: wait and check \`aive vision status ${media.id}\` until it says the index is there (or run this again with --wait).`, { media: media.id, stage: busy.stage, progress: busy.progress, pid: busy.pid });
    }
    if (signal?.aborted === true) throw a.error("PROCESS_ABORTED", "Waiting for the index was cancelled.", "Run the command again when you want to continue.");
    if (Date.now() - told > 10_000) {
      a.log(`${media.id}: ${what}; waiting for it to finish`);
      told = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 1000));
  }
}

/** {@link indexMedia} with the lock held. */
async function indexLocked(ctx: PluginContext, media: IndexMedia, opts: { force?: boolean; signal?: AbortSignal }, lock: HeldLock): Promise<IndexResult> {
  const a = ctx.aive;
  const info = media.ref.info;
  if (info === undefined) throw a.error("MEDIA_NOT_IMPORTED", `Media ${media.id} has no probe information.`, "Import the file with `aive import` first.");
  const s = readSettings(ctx);
  const signal = opts.signal ?? ctx.signal;
  const force = opts.force === true;
  const label = `index ${media.id}`;
  const dir = a.analysis.analysisDir(media.projectDir, media.id);
  const warnings: string[] = [];
  let transcriptError: string | undefined;

  // Stage 1: shots and thumbnails (one decode pass).
  a.progress(`${label}: pictures`, 0);
  lock.set("pictures", 0);
  let scanned: ScanResult = { shots: [], thumbs: [] };
  if (info.hasVideo) {
    scanned = await keepUntilDone(dir, force ? ["shots", "thumbs"] : [], () =>
      scan(ctx, media, { sceneThreshold: s.sceneThreshold, baseFps: s.baseFps, thumbWidth: s.cellWidth, ...(signal === undefined ? {} : { signal }), ...(s.threads === undefined ? {} : { threads: s.threads }) }));
  } else {
    // Audio only: indexed, with no shots, so `show` and `status` work on it like on any media.
    await a.analysis.writeAnalysis(media.projectDir, media.id, "shots", [], { fingerprint: info.fingerprint, params: { v: 1, audioOnly: true }, producer: PLUGIN });
    await a.analysis.deleteAnalysis(media.projectDir, media.id, "thumbs");
  }

  // Stage 2: transcript. Failing here must not lose the visual index, nor an older transcript.
  a.progress(`${label}: transcript`, 0.4);
  lock.set("transcript", 0);
  if (s.transcriptEnabled) {
    await keepUntilDone(dir, force ? ["transcript"] : [], async () => {
      try {
        await transcribe(ctx, media, { model: s.model, language: s.language, chunkSeconds: s.chunkSeconds, ...(signal === undefined ? {} : { signal }), ...(s.threads === undefined ? {} : { threads: s.threads }) });
        await a.analysis.deleteAnalysis(media.projectDir, media.id, "transcript-error");
      } catch (err) {
        if (signal?.aborted) throw err;
        transcriptError = errorText(err);
        warnings.push(`could not transcribe ${media.id}: ${transcriptError}`);
        a.log(`warning: ${warnings[warnings.length - 1]}`);
        await a.analysis.writeAnalysis(media.projectDir, media.id, "transcript-error", { reason: transcriptError }, { fingerprint: info.fingerprint, params: {}, producer: PLUGIN });
      }
    });
  } else {
    await a.analysis.deleteAnalysis(media.projectDir, media.id, "transcript-error");
  }

  // Stage 3: index sheets, then the text.
  a.progress(`${label}: sheets`, 0.8);
  lock.set("sheets", 0);
  const sheets = scanned.thumbs.length === 0 ? [] : await buildSheets(ctx, media, info, scanned, s, force);
  if (scanned.thumbs.length === 0) await a.analysis.deleteAnalysis(media.projectDir, media.id, "sheets");
  const timeline = await writeTimeline(ctx, media);
  a.progress(`${label}: done`, 1);

  const stored = await loadIndex(ctx, media.projectDir, media.id, info);
  const tokens = sheets.reduce((n, x) => n + x.tokens, 0);
  return {
    media: media.id,
    name: path.basename(media.ref.path),
    duration: info.duration,
    shots: scanned.shots,
    sheets,
    tokens,
    passes: planPasses(sheets, s.tokenBudget),
    tokenBudget: s.tokenBudget,
    transcript: stored.transcript === null ? null : { model: stored.transcript.model, language: stored.transcript.language, words: stored.transcript.words.length },
    ...(transcriptError === undefined ? {} : { transcriptError }),
    timeline: timeline.path,
    warnings,
  };
}

/** A description to write: by shot number or by source time range. */
export type DescribeTarget = number | [number, number];

/** What {@link describeShots} reports per description. */
export interface Described {
  /** The shot the description is attached to (the one it overlaps most). */
  shot: number;
  t0: number;
  t1: number;
  text: string;
  by: string;
}

/**
 * Writes descriptions (what the picture shows) for shots or source time ranges, then regenerates `timeline.md`.
 * A description stays visible on every shot its range overlaps; a newer one replaces an older one only when it covers the
 * older one's whole range. All items (each with its own `by`, else `defaultBy`) are checked before anything is written,
 * then written once. Stored under kind `descriptions` with empty parameters (media fingerprint only), so they survive re-scans.
 * @throws AiveError NOT_INDEXED, NO_PICTURE, SHOT_NOT_FOUND, BAD_RANGE, EMPTY_DESCRIPTION.
 */
export async function describeShots(
  ctx: PluginContext,
  media: Pick<IndexMedia, "id" | "ref" | "projectDir">,
  items: { target: DescribeTarget; text: string; by?: string }[],
  defaultBy = "claude",
): Promise<{ described: Described[]; describedShots: number; shots: number; timeline: string }> {
  const a = ctx.aive;
  const info = media.ref.info;
  if (info === undefined) throw a.error("MEDIA_NOT_IMPORTED", `Media ${media.id} has no probe information.`, "Import the file with `aive import` first.");
  const { shots, descriptions } = await loadIndex(ctx, media.projectDir, media.id, info);
  if (shots === null) throw a.error("NOT_INDEXED", `${media.id} is not indexed yet, so there is nothing to describe.`, `Run \`aive vision index ${media.id}\` first.`);
  if (shots.length === 0) throw a.error("NO_PICTURE", `${media.id} has no picture (audio only), so there is nothing to describe.`, `Its transcript is in \`aive vision show ${media.id}\`.`);
  const at = new Date().toISOString();
  const fresh: { d: Description; shot: number }[] = [];
  for (const { target, text, by } of items) {
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean === "") throw a.error("EMPTY_DESCRIPTION", "A description must not be empty.", "Write a short sentence about what the picture shows.");
    let t0: number;
    let t1: number;
    if (typeof target === "number") {
      const shot = shots.find((x) => x.n === target);
      if (shot === undefined) {
        throw a.error("SHOT_NOT_FOUND", `${media.id} has no shot #${target} (shots are #1 to #${shots.length}).`, `Use \`aive vision show ${media.id}\` to see the shots.`, { shot: target, shots: shots.length });
      }
      [t0, t1] = [shot.t0, shot.t1];
    } else {
      [t0, t1] = target;
      if (!(t1 > t0) || t0 < 0 || t0 >= info.duration) {
        throw a.error("BAD_RANGE", `Range ${clock(t0)}–${clock(t1)} is empty or outside ${media.id} (0:00.0–${clock(info.duration)}, source time).`, "Give the range as start-end in source time, e.g. 1:05-1:35.");
      }
      t1 = Math.min(t1, info.duration);
    }
    fresh.push({ d: { t0, t1, text: clean, by: by ?? defaultBy, at }, shot: bestShot(shots, t0, t1)! });
  }
  // A newer description replaces the older ones it covers completely; the rest stay.
  let next = [...descriptions];
  for (const { d } of fresh) next = [...next.filter((old) => !covers(d, old)), d];
  next.sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1);
  await a.analysis.writeAnalysis(media.projectDir, media.id, "descriptions", next, { fingerprint: info.fingerprint, params: {}, producer: PLUGIN });
  const timeline = await writeTimeline(ctx, media);
  return {
    described: fresh.map(({ d, shot }) => ({ shot, t0: d.t0, t1: d.t1, text: d.text, by: d.by })),
    describedShots: attachDescriptions(shots, next).size,
    shots: shots.length,
    timeline: timeline.path,
  };
}
