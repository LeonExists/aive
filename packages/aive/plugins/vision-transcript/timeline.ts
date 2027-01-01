/**
 * Pure helpers of the vision index: time formatting, matching descriptions to shots, sheet/cell references,
 * token passes and the text of `timeline.md`. No I/O here, so everything is unit-testable.
 *
 * All times are SOURCE seconds (the media file's own clock), never timeline time.
 */
import path from "node:path";
import type { ContactSheet, Shot, Transcript } from "../../src/core/types.ts";

/** A contact sheet of the index: a {@link ContactSheet} plus which shot every cell shows. */
export interface IndexSheet extends ContactSheet {
  /** Distinct shot numbers covered by the sheet, ascending. */
  shots: number[];
  /** Shot number of each cell, in cell (reading) order. */
  cellShots: number[];
}

/** What the vision subagent wrote about a moment of the picture. Times are source seconds. */
export interface Description {
  t0: number;
  t1: number;
  text: string;
  /** Who wrote it, e.g. "claude". */
  by: string;
  /** ISO time it was written. */
  at: string;
}

/** Sheets grouped into passes that each stay within a token budget. */
export interface Pass {
  /** 1-based sheet numbers in this pass. */
  sheets: number[];
  tokens: number;
}

/** Formats source seconds as `m:ss.s` (or `h:mm:ss.s`), rounded to a tenth: `65` gives `1:05.0`. */
export function clock(t: number): string {
  const total = Math.round(Math.max(0, t) * 10) / 10;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total - h * 3600) / 60);
  const s = (total - h * 3600 - m * 60).toFixed(1).padStart(4, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Like {@link clock} but without the tenth when it is zero: `65` gives `1:05`, `65.5` gives `1:05.5`. Used inside `[a–b]` prefixes. */
export function clockShort(t: number): string {
  return clock(t).replace(/\.0$/, "");
}

/** Thousands separators for token counts: `1700` gives `1,700`. */
export function thousands(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/**
 * The shot a range overlaps most (ties go to the earlier shot), or undefined when it overlaps none.
 * A zero-length range counts as the shot that contains its time.
 */
export function bestShot(shots: readonly Shot[], t0: number, t1: number): number | undefined {
  let best: number | undefined;
  let bestOverlap = 0;
  for (const s of shots) {
    const overlap = Math.min(t1, s.t1) - Math.max(t0, s.t0);
    if (overlap > bestOverlap + 1e-9) {
      best = s.n;
      bestOverlap = overlap;
    }
  }
  if (best !== undefined) return best;
  if (t1 <= t0) return shots.find((s) => t0 >= s.t0 && t0 < s.t1)?.n;
  return undefined;
}

/** Overlap (seconds) a description needs with a shot to count as being about it (or half the shot, for very short shots). */
const MIN_OVERLAP = 0.1;

/** True when the description overlaps the shot by at least 0.1 s (or half of a shot shorter than 0.2 s). */
export function overlapsShot(shot: Shot, d: { t0: number; t1: number }): boolean {
  const overlap = Math.min(d.t1, shot.t1) - Math.max(d.t0, shot.t0);
  return overlap >= Math.min(MIN_OVERLAP, (shot.t1 - shot.t0) / 2) - 1e-9;
}

/**
 * Attaches descriptions to the current shots by time: every description that overlaps a shot belongs to it, sorted by
 * start. So descriptions written for one scan stay visible, on the right moments, after a re-scan with other boundaries
 * (several old shots merged into one give that shot several descriptions). Returns shot number to descriptions.
 */
export function attachDescriptions(shots: readonly Shot[], descriptions: readonly Description[]): Map<number, Description[]> {
  const out = new Map<number, Description[]>();
  for (const s of shots) {
    const mine = descriptions.filter((d) => overlapsShot(s, d)).sort((x, y) => x.t0 - y.t0 || x.t1 - y.t1 || x.at.localeCompare(y.at));
    if (mine.length > 0) out.set(s.n, mine);
  }
  return out;
}

/** True when `a` spans the whole range of `b` (within 0.1 s): writing `a` makes `b` redundant. */
export function covers(a: { t0: number; t1: number }, b: { t0: number; t1: number }): boolean {
  return a.t0 <= b.t0 + MIN_OVERLAP && a.t1 >= b.t1 - MIN_OVERLAP;
}

/** Groups consecutive sheets into passes of at most `budget` tokens (a sheet larger than the budget gets a pass of its own). */
export function planPasses(sheets: readonly { tokens: number }[], budget: number): Pass[] {
  const passes: Pass[] = [];
  let cur: Pass = { sheets: [], tokens: 0 };
  sheets.forEach((s, i) => {
    if (cur.sheets.length > 0 && cur.tokens + s.tokens > budget) {
      passes.push(cur);
      cur = { sheets: [], tokens: 0 };
    }
    cur.sheets.push(i + 1);
    cur.tokens += s.tokens;
  });
  if (cur.sheets.length > 0) passes.push(cur);
  return passes;
}

/** A shot's cells: per sheet (1-based) the first and last cell (1-based). */
export interface CellRef {
  sheet: number;
  first: number;
  last: number;
}

/** Where a shot's thumbnails are, per sheet. */
export function cellRefs(sheets: readonly IndexSheet[], shot: number): CellRef[] {
  const out: CellRef[] = [];
  sheets.forEach((sheet, si) => {
    const cells = sheet.cellShots.flatMap((n, ci) => (n === shot ? [ci + 1] : []));
    if (cells.length > 0) out.push({ sheet: si + 1, first: cells[0]!, last: cells[cells.length - 1]! });
  });
  return out;
}

/** `sheet 1 cells 8–10` or `sheet 1 cell 8`, several places joined by commas; empty when the shot has no thumbnail. */
export function cellRefText(refs: readonly CellRef[]): string {
  return refs.map((r) => (r.first === r.last ? `sheet ${r.sheet} cell ${r.first}` : `sheet ${r.sheet} cells ${r.first}–${r.last}`)).join(", ");
}

/**
 * The source time a sheet covers: from its first cell to the end of the last shot it shows (the last thumbnail of a shot
 * sits somewhere inside it, so the cell time alone would under-report what the sheet covers).
 */
export function sheetRange(sheet: Pick<IndexSheet, "cells" | "cellShots">, shots: readonly { n: number; t1: number }[]): { t0: number; t1: number } {
  const t0 = sheet.cells[0]?.t ?? 0;
  const lastCell = sheet.cells[sheet.cells.length - 1]?.t ?? t0;
  const last = shots.find((s) => s.n === sheet.cellShots[sheet.cellShots.length - 1]);
  return { t0, t1: Math.max(lastCell, last?.t1 ?? lastCell) };
}

/** `1-4` for a run of consecutive numbers, else `1, 3, 5`; `none` when empty. */
export function shotListText(shots: readonly number[]): string {
  if (shots.length === 0) return "none";
  const consecutive = shots.every((n, i) => i === 0 || n === shots[i - 1]! + 1);
  return consecutive && shots.length > 1 ? `${shots[0]}-${shots[shots.length - 1]}` : shots.join(", ");
}

/** The words of each shot (by the middle of the word), joined with spaces. The last shot also takes words at its very end. */
export function saidPerShot(shots: readonly Shot[], transcript: Transcript): Map<number, string> {
  const out = new Map<number, string[]>();
  for (const w of transcript.words) {
    const mid = (w.t0 + w.t1) / 2;
    const shot = shots.find((s) => mid >= s.t0 && mid < s.t1) ?? (mid >= (shots[shots.length - 1]?.t1 ?? Infinity) ? shots[shots.length - 1] : undefined);
    if (shot === undefined) continue;
    const list = out.get(shot.n);
    if (list === undefined) out.set(shot.n, [w.w]);
    else list.push(w.w);
  }
  return new Map([...out].map(([n, words]) => [n, words.join(" ")]));
}

/** Everything `timeline.md` is made from. */
export interface TimelineInput {
  id: string;
  /** File name shown in the heading. */
  name: string;
  duration: number;
  /** Absolute project folder: sheet paths are listed relative to it. */
  projectDir: string;
  shots: readonly Shot[];
  sheets: readonly IndexSheet[];
  /** Null when there is none. */
  transcript: Transcript | null;
  /** True when transcription is switched off (for the header wording). */
  transcriptOff: boolean;
  /** Why the last transcription attempt failed, when it did. */
  transcriptError?: string;
  descriptions: readonly Description[];
  /** Only these shots are listed (default all); the sheets listed are those showing them. */
  only?: ReadonlySet<number>;
  /** One line under the header saying what was left out (e.g. "Showing shots 3-4 of 6"). */
  filterNote?: string;
}

/** One shot as data (the same facts `timeline.md` prints, for `--json`). */
export interface ShotEntry {
  n: number;
  t0: number;
  t1: number;
  sheetCells: CellRef[];
  /** What the picture shows, one entry per description overlapping the shot. */
  pictures: { t0: number; t1: number; text: string; by: string }[];
  /** What is said (whole); null when there is no transcript, "" when nothing is said. */
  said: string | null;
}

/** One line of text: newlines and runs of spaces collapsed, double quotes turned into single ones and quotes at both ends dropped. */
const oneLine = (s: string): string => s.replace(/\s+/g, " ").replaceAll('"', "'").replace(/^['“”‘’«»\s]+|['“”‘’«»\s]+$/g, "");

/** The shots of the input (after `only`) with their sheet cells, pictures and said text. */
export function shotEntries(input: TimelineInput): ShotEntry[] {
  const attached = attachDescriptions(input.shots, input.descriptions);
  const said = input.transcript === null ? null : saidPerShot(input.shots, input.transcript);
  return input.shots
    .filter((s) => input.only === undefined || input.only.has(s.n))
    .map((s) => ({
      n: s.n,
      t0: s.t0,
      t1: s.t1,
      sheetCells: cellRefs(input.sheets, s.n),
      pictures: (attached.get(s.n) ?? []).map((d) => ({ t0: d.t0, t1: d.t1, text: oneLine(d.text), by: d.by })),
      said: said === null ? null : oneLine(said.get(s.n) ?? ""),
    }));
}

/** The `Picture:` text of a shot: plain for one description, `[a–b] text; [a–b] text` for several. */
function pictureText(pictures: ShotEntry["pictures"]): string {
  if (pictures.length === 0) return "(not described yet)";
  if (pictures.length === 1) return pictures[0]!.text;
  return pictures.map((d) => `[${clockShort(d.t0)}–${clockShort(d.t1)}] ${d.text}`).join("; ");
}

/**
 * The text of `timeline.md`: plain, compact and greppable. Header (with the text's own token estimate), the sheet
 * files, then one block per shot with its source time range, where to find its thumbnails, what the picture shows
 * (`Picture:`, written by the vision subagent) and what is said (`Said:`, whole, however long the shot), and a footer
 * pointing at the closer-look commands. Media without a picture list the transcript by segment instead.
 */
export function renderTimeline(input: TimelineInput): string {
  const { transcript } = input;
  const tokens = input.sheets.reduce((n, s) => n + s.tokens, 0);
  const base = transcript === null ? (input.transcriptOff ? "off (transcript.enabled is false)" : "not available")
    : transcript.language === "none" ? `${transcript.model}, no speech found`
    : `${transcript.model}, ${transcript.language}`;
  const error = input.transcriptError === undefined ? "" : oneLine(input.transcriptError).slice(0, 240);
  const transcriptText = error === "" ? base : transcript === null ? `failed (${error})` : `${base} (update failed: ${error})`;
  const sheetText = input.sheets.length === 0 ? "0" : `${input.sheets.length} (~${thousands(tokens)} tokens)`;
  const body: string[] = [];
  if (input.shots.length === 0) {
    body.push("", "No picture (audio only).");
    if (transcript !== null) {
      body.push("", "## Transcript");
      for (const seg of transcript.segments) body.push(`${clock(seg.t0)}–${clock(seg.t1)} "${oneLine(seg.text)}"`);
    }
  } else {
    const entries = shotEntries(input);
    const shown = new Set(entries.map((e) => e.n));
    const listed = input.sheets.flatMap((sheet, i) => (input.only === undefined || sheet.shots.some((n) => shown.has(n)) ? [{ sheet, i }] : []));
    if (listed.length > 0) {
      body.push("", "Sheets (images; paths relative to the project folder):");
      for (const { sheet, i } of listed) {
        const r = sheetRange(sheet, input.shots);
        body.push(`  ${i + 1}: ${path.relative(input.projectDir, sheet.path).split(path.sep).join("/")} · ${clock(r.t0)}–${clock(r.t1)} · shots ${shotListText(sheet.shots)} · ~${thousands(sheet.tokens)} tokens`);
      }
    }
    for (const e of entries) {
      const refs = cellRefText(e.sheetCells);
      body.push("", `## #${e.n} · ${clock(e.t0)}–${clock(e.t1)} (${(e.t1 - e.t0).toFixed(1)} s) · ${refs === "" ? "no thumbnail" : refs}`, `Picture: ${pictureText(e.pictures)}`);
      if (e.said !== null) body.push(`Said: ${e.said === "" ? "(nothing)" : `"${e.said}"`}`);
    }
  }
  body.push("", `Word times: aive transcript ${input.id} --range a-b · Closer look: aive vision zoom ${input.id} a-b`);
  const head = (text: string): string[] => [
    `# ${input.id} · ${input.name} · ${clock(input.duration)} · source time`,
    `Transcript: ${transcriptText} · Shots: ${input.shots.length} · Sheets: ${sheetText} · Text: ~${text} tokens`,
    ...(input.filterNote === undefined ? [] : [input.filterNote]),
  ];
  // The token estimate (characters / 4) is of the whole text, header included.
  const estimate = Math.ceil(`${[...head("0000"), ...body].join("\n")}\n`.length / 4);
  return `${[...head(thousands(estimate)), ...body].join("\n")}\n`;
}
