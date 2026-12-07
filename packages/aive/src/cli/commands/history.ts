/** `aive history`: the saved versions, newest first. */
import { listVersions, type Version } from "../../core/versions.ts";
import { numberOption, parseCommandArgs } from "../args.ts";
import { requireProject, type CoreCommand } from "./shared.ts";

const USAGE = "aive history [--limit <n>]";

/** Local `YYYY-MM-DD HH:mm` of an ISO time. */
function localStamp(iso: string): string {
  const d = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** One history line: `v12  2026-12-07 22:10  cli   Trimmed c1 — why`. */
export function formatVersionLine(v: Version, width: number): string {
  return `${`v${v.n}`.padEnd(width)}  ${localStamp(v.time)}  ${v.source.padEnd(4)}  ${v.message}${v.why === undefined ? "" : ` — ${v.why}`}`;
}

/** The `history` command. */
export const historyCommand: CoreCommand = {
  name: "history",
  summary: "List saved versions, newest first",
  usage: USAGE,
  async run(args, ctx) {
    const parsed = parseCommandArgs(args, { limit: { type: "string" } }, USAGE);
    const limit = numberOption(parsed, "limit", USAGE, { integer: true, min: 1 });
    const all = (await listVersions(requireProject(ctx))).reverse();
    const shown = limit === undefined ? all : all.slice(0, limit);
    if (shown.length === 0) return { data: { versions: [] }, text: "No versions yet. `aive save -m <message>` saves one." };
    const width = `v${shown[0]!.n}`.length;
    const more = shown.length < all.length ? `\n(${all.length - shown.length} older versions not shown; use --limit)` : "";
    return { data: { versions: shown }, text: shown.map((v) => formatVersionLine(v, width)).join("\n") + more };
  },
};
