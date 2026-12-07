/**
 * `aive/changelog.md`: one entry per version (what changed, why), SPEC.md §5.3 and §7.
 * Written by the CLI and by Claude; humans may edit it too, so the parser is tolerant.
 */
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./fsutil.ts";
import { projectPaths } from "./paths.ts";

/** One changelog entry. `time` is ISO when appending; when read back it is the displayed `YYYY-MM-DD HH:mm`. */
export interface ChangelogEntry {
  version: number;
  time: string;
  what: string;
  why?: string;
}

const HEADING = /^##\s+v(\d+)\b[\s·•|:–—-]*(.*)$/;
// `What: x`, `- what: x`, `**What:** x`, `**What**: x`
const WHAT = /^\s*(?:[-*+]\s+)?(?:\*\*)?what(?::\*\*|\*\*:|:)\s*(.*)$/i;
const WHY = /^\s*(?:[-*+]\s+)?(?:\*\*)?why(?::\*\*|\*\*:|:)\s*(.*)$/i;

const pad = (n: number): string => String(n).padStart(2, "0");

/** Formats an ISO time as local `YYYY-MM-DD HH:mm`; unparseable input is returned unchanged. */
function formatLocal(time: string): string {
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return time;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Keeps a value on one line so the entry stays parseable. */
const oneLine = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ").trim();

/** Appends an entry at the end of `aive/changelog.md`, creating the file with a `# Changelog` heading if missing. */
export async function appendChangelog(dir: string, entry: ChangelogEntry): Promise<void> {
  const file = projectPaths(dir).changelog;
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    text = "# Changelog\n";
  }
  const lines = [`## v${entry.version} · ${formatLocal(entry.time)}`, `What: ${oneLine(entry.what)}`];
  if (entry.why !== undefined && oneLine(entry.why) !== "") lines.push(`Why: ${oneLine(entry.why)}`);
  const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  await writeFileAtomic(file, `${base}\n${lines.join("\n")}\n`);
}

/** Reads all entries (`## v<N> · <time>` sections), ignoring any other text. Missing file gives `[]`. */
export async function readChangelog(dir: string): Promise<ChangelogEntry[]> {
  let text: string;
  try {
    text = (await readFile(projectPaths(dir).changelog, "utf8")).replace(/^\uFEFF/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const entries: ChangelogEntry[] = [];
  let cur: { entry: ChangelogEntry; firstText?: string } | null = null;
  const finish = (): void => {
    if (!cur) return;
    if (cur.entry.what === "" && cur.firstText) cur.entry.what = cur.firstText;
    entries.push(cur.entry);
    cur = null;
  };
  for (const line of text.split(/\r?\n/)) {
    const h = HEADING.exec(line);
    if (h) {
      finish();
      cur = { entry: { version: Number(h[1]), time: (h[2] ?? "").trim(), what: "" } };
      continue;
    }
    // `#` and `##` headings end the entry; `###` and deeper belong to it.
    if (/^#{1,2}\s/.test(line)) {
      finish();
      continue;
    }
    if (!cur) continue;
    const what = WHAT.exec(line);
    const why = WHY.exec(line);
    if (what && cur.entry.what === "") cur.entry.what = what[1]!.trim();
    else if (why && cur.entry.why === undefined) cur.entry.why = why[1]!.trim();
    else if (!cur.firstText && line.trim() !== "" && !line.startsWith("#")) cur.firstText = line.trim();
  }
  finish();
  return entries;
}

/** The last entry in the file, or null when there is none. */
export async function lastChangelogEntry(dir: string): Promise<ChangelogEntry | null> {
  const all = await readChangelog(dir);
  return all[all.length - 1] ?? null;
}
