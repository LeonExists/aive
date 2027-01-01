/**
 * `aive vision find` (one entry point for "the part where I look at my phone": shot descriptions and speech) and
 * `aive vision timeline` (the text view of the EDITED project for Claude). Source time and timeline time are labelled
 * everywhere: a candidate has a `source` range (the media file's clock) and the `timeline` ranges where it is in the edit.
 */
import type { CommandResult, PluginContext } from "../../src/core/plugin-api.ts";
import type { ResolvedClip } from "../../src/core/timeline.ts";
import { clock2, exactTime, findMedia, mediaEntries, ms, numberOption, oneLine, openEdit, parse, plural, range2, textTokens, usageError } from "./common.ts";
import { loadIndex, type StoredIndex } from "./indexer.ts";
import { attachDescriptions, bestShot, clock, thousands } from "./timeline.ts";
import { clipMap, clipsInOrder, contentWords, locate, saidInClip, sentences, timelineSpots, tokens, transcriptTokens, type Located } from "./words.ts";

// ---------------------------------------------------------------------------
// aive vision find

/** One place the query matches. */
export interface Candidate {
  kind: "picture" | "speech";
  media: string;
  /** Source range (the media file's clock): the shot or description for pictures, the sentence for speech. */
  source: [number, number];
  /** Speech only: the source range of the matched words inside the sentence. */
  matched?: [number, number];
  /** Where that moment is in the current edit (timeline time); empty when it is not. */
  timeline: [number, number][];
  /** The clips behind `timeline`, same order. */
  clips: string[];
  /** The shot, for pictures (and the shot a sentence starts in). */
  shot?: number;
  /** The description or the sentence that matched. */
  text: string;
  /** True when the query words were found loosely only (phone in smartphone). */
  loose: boolean;
  /** `aive cut delete …` for each place in the edit (timeline ranges rounded outwards to the millisecond). */
  cuts: string[];
}

/** A candidate with what ranks it. */
interface Ranked extends Candidate {
  exact: boolean;
  contiguous: boolean;
  /** How many of the query's words this place has. */
  hits: number;
  density: number;
}

/** `aive vision find`. */
export async function runFind(args: string[], ctx: PluginContext, usage: string): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { media: { type: "string" }, limit: { type: "string" } }, usage);
  if (positionals.length === 0) throw usageError(a, '`aive vision find` needs what to look for, e.g. `aive vision find "phone"`.', usage);
  const text = positionals.join(" ");
  const all = tokens(text);
  if (all.length === 0) throw usageError(a, `"${text}" has no words to search for.`, usage);
  const query = contentWords(all); // "the part where I look at my phone" -> look, phone
  const minMatched = Math.max(1, Math.ceil(query.length / 2)); // a place needs at least half of the words; more matched words rank first
  const limit = numberOption(a, "limit", values.limit, usage, { min: 1, integer: true }) ?? 8;
  const { dir, project } = await openEdit(ctx, false);
  const wanted = typeof values.media === "string" ? findMedia(a, project, values.media) : undefined;
  const why = text.replace(/"/g, "'");
  // The spots are frame-snapped already; exactTime writes them to the millisecond (what `cut delete` reads), which is
  // the same frame. No widening: one extra millisecond would shorten the timeline by a frame.
  const cutFor = (from: number, to: number): string => `aive cut delete ${exactTime(a, from)}-${exactTime(a, to)} --why "remove ${why}"`;
  const found: Ranked[] = [];
  const vocabulary = new Set<string>();
  let describedShots = 0;
  let totalShots = 0;
  let descriptions = 0;
  let withTranscript = 0;
  const notIndexed: string[] = [];
  for (const [id, ref] of mediaEntries(project, wanted)) {
    const idx: StoredIndex = await loadIndex(ctx, dir, id, ref.info!);
    if (idx.shots === null && idx.transcript === null) notIndexed.push(id);
    const shots = idx.shots ?? [];
    totalShots += shots.length;
    describedShots += attachDescriptions(shots, idx.descriptions).size;
    descriptions += idx.descriptions.length;
    if (idx.transcript !== null) withTranscript++;
    const add = (c: Omit<Candidate, "timeline" | "clips" | "cuts" | "loose">, m: Located, keep: (rc: ResolvedClip) => boolean): void => {
      const spots = timelineSpots(a, project, id, c.source[0], c.source[1], keep);
      found.push({ ...c, timeline: spots.map((s) => [s.from, s.to]), clips: spots.map((s) => s.clip), cuts: spots.map((s) => cutFor(s.from, s.to)), loose: !m.exact, exact: m.exact, contiguous: m.contiguous, hits: m.matched, density: m.density });
    };
    for (const d of idx.descriptions) {
      const words = tokens(d.text);
      for (const w of words) vocabulary.add(w);
      const m = locate(query, words.map((t, i) => ({ text: t, word: i })), minMatched);
      if (m === null) continue;
      const shot = bestShot(shots, d.t0, d.t1);
      add({ kind: "picture", media: id, source: [d.t0, d.t1], ...(shot === undefined ? {} : { shot }), text: oneLine(d.text) }, m, (rc) => rc.kind === "video" && !rc.hidden);
    }
    const words = idx.transcript?.words ?? [];
    for (const sen of sentences(words)) {
      const toks = transcriptTokens(words.slice(sen.first, sen.last + 1), sen.first);
      for (const t of toks) vocabulary.add(t.text);
      const m = locate(query, toks, minMatched);
      if (m === null) continue;
      const shot = bestShot(shots, sen.t0, sen.t1);
      add({ kind: "speech", media: id, source: [sen.t0, sen.t1], matched: [words[m.first]!.t0, words[m.last]!.t1], ...(shot === undefined ? {} : { shot }), text: oneLine(sen.text) }, m, (rc) => !rc.muted);
    }
  }
  found.sort((x, y) => y.hits - x.hits || Number(y.exact) - Number(x.exact) || Number(y.contiguous) - Number(x.contiguous) || Number(y.kind === "picture") - Number(x.kind === "picture") || y.density - x.density || x.source[0] - y.source[0]);
  const shown = found.slice(0, limit);

  const notes: string[] = [];
  const similar: { word: string; similar: string }[] = [];
  if (found.length === 0) {
    for (const q of query) {
      if (vocabulary.has(q)) continue;
      const s = a.suggest.closest(q, vocabulary);
      if (s !== undefined) similar.push({ word: q, similar: s });
    }
    if (similar.length > 0) notes.push(`similar words: ${similar.map((s) => `${s.word} → ${s.similar}`).join(", ")}`);
  }
  if (totalShots > 0 && descriptions === 0) notes.push(`No shot has a description yet, so pictures cannot be searched. Describe them: let the vision subagent look at the sheets of \`aive vision show <media>\` and write what it sees with \`aive vision describe <media> --from-file <descriptions.json>\`; then run this again.`);
  else if (totalShots > 0 && describedShots < totalShots) notes.push(`Only ${describedShots} of ${totalShots} shots are described; pictures of the others cannot match.`);
  if (withTranscript === 0) notes.push("No media has a transcript, so speech cannot be searched (`aive vision index`).");
  if (notIndexed.length > 0) notes.push(`Not indexed yet: ${notIndexed.join(", ")} (\`aive vision index ${notIndexed[0]}\`).`);

  const lines: string[] = [];
  if (found.length === 0) lines.push(`Nothing found for "${text}" (descriptions and transcript; at least ${minMatched} of: ${query.join(", ")}).`);
  else lines.push(`${plural(found.length, "candidate")} for "${text}"${found.length > shown.length ? `, showing ${shown.length}` : ""}. Source time = the media file's clock; timeline time = the current edit.`);
  shown.forEach((c, i) => {
    const what = `${c.kind}${c.shot === undefined ? "" : ` · shot #${c.shot}`}${c.loose ? " · similar word" : ""}${c.hits < query.length ? ` · ${c.hits} of ${query.length} words` : ""}`;
    lines.push(`${i + 1}. ${what} · ${c.media} · source ${exactTime(a, c.source[0])}–${exactTime(a, c.source[1])} · "${c.text}"`);
    if (c.timeline.length === 0) {
      lines.push("   not in the current edit (cut out or never placed): nothing to cut");
      return;
    }
    lines.push(`   in the edit: ${c.timeline.map(([f, t], k) => `timeline ${exactTime(a, f)}–${exactTime(a, t)} (clip ${c.clips[k]})`).join(", ")}`);
    lines.push(`   → ${c.cuts[0]}${c.cuts.length > 1 ? `   (first of ${c.cuts.length} places; ranges shift after a cut, so find again before the next)` : ""}`);
  });
  for (const n of notes) lines.push(`note: ${n}`);

  return {
    data: {
      query: text,
      queryWords: query,
      timeSpaces: { source: "media file clock", timeline: "current edit" },
      candidates: shown.map((c) => ({
        kind: c.kind,
        media: c.media,
        source: c.source.map(ms),
        ...(c.matched === undefined ? {} : { matched: c.matched.map(ms) }),
        timeline: c.timeline.map(([f, t]) => [ms(f), ms(t)]),
        clips: c.clips,
        cut: c.cuts[0] ?? null,
        cuts: c.cuts,
        ...(c.shot === undefined ? {} : { shot: c.shot }),
        loose: c.loose,
        matchedWords: c.hits,
        text: c.text,
      })),
      total: found.length,
      described: { shots: describedShots, of: totalShots },
      similarWords: similar,
      notes,
    },
    text: lines.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// aive vision timeline

/** `aive vision timeline`: the edited project as text, clip by clip, in timeline time. */
export async function runTimelineView(args: string[], ctx: PluginContext, usage: string): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { range: { type: "string" } }, usage);
  if (positionals.length > 0) throw usageError(a, "`aive vision timeline` takes no media; it shows the edit.", usage);
  const range = typeof values.range === "string" ? a.timeline.parseRange(values.range) : undefined;
  const { dir, project, version, unsaved } = await openEdit(ctx, false);
  const duration = a.timeline.timelineDuration(project);
  const indexes = new Map<string, StoredIndex | null>();
  const indexOf = async (media: string): Promise<StoredIndex | null> => {
    if (!indexes.has(media)) {
      const info = project.media[media]?.info;
      indexes.set(media, info === undefined ? null : await loadIndex(ctx, dir, media, info));
    }
    return indexes.get(media) ?? null;
  };

  const body: string[] = [];
  const clips = [];
  let covered = range?.[0] ?? 0;
  for (const rc of clipsInOrder(a, project)) {
    const map = clipMap(a, project, rc);
    if (range !== undefined && (map.end <= range[0] || map.start >= range[1])) continue;
    const idx = await indexOf(rc.mediaId);
    const file = project.media[rc.mediaId]?.path.split(/[\\/]/).pop() ?? rc.mediaId;
    if (rc.kind === "video") {
      if (map.start > covered + 1e-6) body.push("", `(gap ${clock2(covered)}–${clock2(map.start)}: nothing on the picture)`);
      covered = Math.max(covered, map.end);
    }
    body.push("", `## ${rc.clip.id} · ${rc.trackId} · timeline ${range2(map.start, map.end)} (${(map.end - map.start).toFixed(2)} s) · ${rc.mediaId} ${file} source ${clock(rc.srcIn)}–${clock(rc.srcOut)}${rc.hidden ? " · hidden" : ""}${rc.muted ? " · muted" : ""}`);
    const lo = range === undefined ? map.start : Math.max(map.start, range[0]);
    const hi = range === undefined ? map.end : Math.min(map.end, range[1]);
    const toTl = (s: number): number => Math.min(map.end, Math.max(map.start, map.start + (s - rc.srcIn)));
    const srcLo = rc.srcIn + (lo - map.start);
    const srcHi = rc.srcIn + (hi - map.start);
    // Picture: the descriptions overlapping what is shown of the source, in timeline time.
    const pictures: { t0: number; t1: number; source: [number, number]; text: string; shot?: number }[] = [];
    if (rc.kind === "video" && !rc.hidden) {
      if (idx === null || idx.shots === null) body.push(`Picture: (media ${rc.mediaId} is not indexed: \`aive vision index ${rc.mediaId}\`)`);
      else {
        for (const d of idx.descriptions) {
          if (!(d.t0 < srcHi && d.t1 > srcLo)) continue;
          const shot = bestShot(idx.shots, d.t0, d.t1);
          pictures.push({ t0: toTl(Math.max(d.t0, srcLo)), t1: toTl(Math.min(d.t1, srcHi)), source: [d.t0, d.t1], text: oneLine(d.text), ...(shot === undefined ? {} : { shot }) });
        }
        body.push(`Picture: ${pictures.length === 0 ? "(not described yet)" : pictures.map((p) => `[${range2(p.t0, p.t1)}] ${p.text}${p.shot === undefined ? "" : ` (shot #${p.shot})`}`).join("; ")}`);
      }
    }
    // Said: the words inside the clip, cut to it, mapped through it.
    let said = null as ReturnType<typeof saidInClip> | null;
    if (rc.muted) body.push("Said: (muted)");
    else if (idx?.transcript == null) body.push(`Said: (no transcript${idx === null ? "" : ` for ${rc.mediaId}`})`);
    else {
      said = saidInClip(map, idx.transcript, range);
      if (said.segments.length === 0) body.push("Said: (nothing)");
      else body.push("Said:", ...said.segments.map((s) => `  [${range2(s.t0, s.t1)}] ${s.text}`));
    }
    clips.push({
      clip: rc.clip.id,
      track: rc.trackId,
      kind: rc.kind,
      media: rc.mediaId,
      timeline: [map.start, map.end],
      source: [rc.srcIn, rc.srcOut],
      hidden: rc.hidden,
      muted: rc.muted,
      pictures: pictures.map((p) => ({ t0: p.t0, t1: p.t1, source: p.source, text: p.text, ...(p.shot === undefined ? {} : { shot: p.shot }) })),
      said: said === null ? null : said.segments.map((s) => ({ t0: s.t0, t1: s.t1, text: s.text, source: s.source })),
    });
  }
  if (clips.length === 0) body.push("", range === undefined ? "(the timeline has no clips)" : `(no clips in timeline ${clock(range[0])}–${clock(range[1])})`);
  const head = (tokensText: string): string[] => [
    `# timeline v${version}${unsaved ? " (+ unsaved edits)" : ""} · ${clock2(duration)} · timeline time`,
    `Clips: ${clips.length}${range === undefined ? "" : ` in timeline ${clock(range[0])}–${clock(range[1])}`} · Text: ~${tokensText} tokens`,
  ];
  const foot = ["", "Word times: aive transcript --timeline [--range a-b] --words · Pictures: aive vision verify [--cuts | t1,t2 | a-b@fps] · Find: aive vision find \"<text>\""];
  const estimate = textTokens(`${[...head("0000"), ...body, ...foot].join("\n")}\n`);
  const out = `${[...head(thousands(estimate)), ...body, ...foot].join("\n")}\n`;
  return { data: { version, timeSpace: "timeline", duration, ...(range === undefined ? {} : { range }), clips, text: out }, text: out.trimEnd() };
}

