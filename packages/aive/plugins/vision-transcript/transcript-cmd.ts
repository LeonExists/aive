/**
 * `aive transcript`: the words of a media file (source time) or of the edited result (timeline time), and
 * `aive transcript search` for a spoken phrase. Two time spaces, always labelled in the output: SOURCE time is the media
 * file's own clock, TIMELINE time is the edited result.
 */
import path from "node:path";
import type { CliCommand, CommandResult, PluginContext } from "../../src/core/plugin-api.ts";
import type { Project, Transcript } from "../../src/core/types.ts";
import { clock2, findMedia, mediaEntries, numberOption, openEdit, parse, plural, range2, usageError, ms } from "./common.ts";
import { loadIndex } from "./indexer.ts";
import { clock } from "./timeline.ts";
import { clipMap, clipsInOrder, closestRun, findPhrase, piecesIn, saidInClip, segmentOfWords, timelineSpots, tokens, transcriptTokens } from "./words.ts";

const USAGE = [
  "aive transcript [<media>] [--range a-b] [--words]",
  "aive transcript --timeline [<media>] [--range a-b] [--words]",
  'aive transcript search "<phrase>" [--media m1] [--timeline] [--limit N]',
  "",
  "Without --timeline: the words of the media in SOURCE time (the file's own clock); --range is a source range.",
  "With --timeline: what the edited result says, in TIMELINE time: each audible clip's words mapped through the clip (frame-consistent with the render), grouped by clip id; --range is a timeline range.",
  "Segments print one per line as `[1:05.50–1:07.73] text`; --words adds the start time of every word. Add --json for machine-readable output.",
  "search: normalised (case and punctuation ignored) word-sequence match; every hit shows the source range of the matched words and the sentence around it, and where the moment is in the edit its timeline range and clip id (none = cut out or never placed). --timeline keeps only hits in the edit. No hit: the closest phrase, if any.",
].join("\n");

/** A transcript with the media it belongs to. */
interface Loaded {
  id: string;
  file: string;
  transcript: Transcript;
}

/** Transcripts of the wanted media (all with one when none is named); a named media without transcript is an error. */
async function loadTranscripts(ctx: PluginContext, dir: string, project: Project, wanted: string | undefined): Promise<Loaded[]> {
  const a = ctx.aive;
  const out: Loaded[] = [];
  for (const [id, ref] of mediaEntries(project, wanted)) {
    const { transcript } = await loadIndex(ctx, dir, id, ref.info!);
    if (transcript !== null) out.push({ id, file: path.basename(ref.path), transcript });
  }
  if (out.length === 0) {
    throw a.error("NO_TRANSCRIPT", wanted === undefined ? "No media of this project has a transcript." : `${wanted} has no transcript.`, `Run \`aive vision index ${wanted ?? "<media>"}\` (needs transcript.enabled and an installed model; see \`aive doctor\`).`, wanted === undefined ? undefined : { media: wanted });
  }
  return out;
}

/** The `--range` option, or undefined. */
function rangeOption(ctx: PluginContext, raw: string | boolean | undefined): [number, number] | undefined {
  return typeof raw === "string" ? ctx.aive.timeline.parseRange(raw) : undefined;
}

// ---------------------------------------------------------------------------
// aive transcript [<media>]   (source time)

async function showSource(ctx: PluginContext, values: { range?: string | boolean; words?: string | boolean }, wanted: string | undefined): Promise<CommandResult> {
  const a = ctx.aive;
  const { dir, project } = await openEdit(ctx, false);
  const id = wanted === undefined ? undefined : findMedia(a, project, wanted);
  const range = rangeOption(ctx, values.range);
  const withWords = values.words === true;
  const text: string[] = [];
  const media = [];
  for (const m of await loadTranscripts(ctx, dir, project, id)) {
    const pieces = piecesIn(m.transcript, range?.[0] ?? 0, range?.[1] ?? Infinity);
    const nWords = pieces.reduce((n, p) => n + p.words.length, 0);
    const lang = m.transcript.language === "none" ? "no speech found" : `${m.transcript.model}, ${m.transcript.language}`;
    text.push(`# ${m.id} · ${m.file} · transcript · source time${range === undefined ? "" : ` ${clock(range[0])}–${clock(range[1])}`} · ${lang} · ${plural(pieces.length, "segment")}, ${plural(nWords, "word")}`);
    if (pieces.length === 0) text.push(range === undefined ? "(nothing said)" : `(nothing said in source ${clock(range[0])}–${clock(range[1])})`);
    for (const p of pieces) {
      text.push(`[${range2(p.t0, p.t1)}] ${p.text}`);
      if (withWords) text.push(`  ${p.words.map((w) => `${w.w}@${clock2(w.t0)}`).join(" ")}`);
    }
    media.push({
      media: m.id,
      file: m.file,
      model: m.transcript.model,
      language: m.transcript.language,
      segments: pieces.map((p) => ({ t0: p.t0, t1: p.t1, text: p.text, ...(withWords ? { words: p.words.map((w) => ({ w: w.w, t0: w.t0, t1: w.t1 })) } : {}) })),
    });
  }
  return { data: { timeSpace: "source", ...(range === undefined ? {} : { range }), media }, text: text.join("\n") };
}

// ---------------------------------------------------------------------------
// aive transcript --timeline   (edited result, timeline time)

async function showTimeline(ctx: PluginContext, values: { range?: string | boolean; words?: string | boolean }, wanted: string | undefined): Promise<CommandResult> {
  const a = ctx.aive;
  const { dir, project, version, unsaved } = await openEdit(ctx, false);
  const id = wanted === undefined ? undefined : findMedia(a, project, wanted);
  const range = rangeOption(ctx, values.range);
  const withWords = values.words === true;
  const transcripts = new Map<string, Transcript | null>();
  const transcriptOf = async (media: string): Promise<Transcript | null> => {
    if (!transcripts.has(media)) {
      const info = project.media[media]?.info;
      transcripts.set(media, info === undefined ? null : (await loadIndex(ctx, dir, media, info)).transcript);
    }
    return transcripts.get(media)!;
  };
  const duration = a.timeline.timelineDuration(project);
  const text = [`# timeline v${version}${unsaved ? " (+ unsaved edits)" : ""} · ${clock2(duration)} · edited result · timeline time${range === undefined ? "" : ` · ${clock(range[0])}–${clock(range[1])}`}`];
  const clips = [];
  for (const rc of clipsInOrder(a, project)) {
    if (rc.muted || (id !== undefined && rc.mediaId !== id)) continue;
    const map = clipMap(a, project, rc);
    if (range !== undefined && (map.end <= range[0] || map.start >= range[1])) continue;
    const transcript = await transcriptOf(rc.mediaId);
    const said = transcript === null ? null : saidInClip(map, transcript, range);
    const head = `## ${rc.clip.id} · ${rc.trackId} · timeline ${clock2(map.start)}–${clock2(map.end)} · ${rc.mediaId} source ${clock(rc.srcIn)}–${clock(rc.srcOut)}`;
    if (said === null) {
      text.push(head, `(no transcript for ${rc.mediaId}: \`aive vision index ${rc.mediaId}\`)`);
      continue;
    }
    if (said.segments.length === 0 && range !== undefined) continue;
    text.push(head);
    if (said.segments.length === 0) text.push("(nothing said)");
    for (const s of said.segments) {
      text.push(`[${range2(s.t0, s.t1)}] ${s.text}`);
      if (withWords) text.push(`  ${s.words.map((w) => `${w.w}@${clock2(w.t0)}`).join(" ")}`);
    }
    clips.push({ ...said, segments: said.segments.map((s) => ({ t0: s.t0, t1: s.t1, text: s.text, source: s.source, ...(withWords ? { words: s.words } : {}) })) });
  }
  if (clips.length === 0) text.push(range === undefined ? "(no audible clip with a transcript)" : "(nothing said in that range)");
  return { data: { timeSpace: "timeline", version, duration, ...(range === undefined ? {} : { range }), clips }, text: text.join("\n") };
}

// ---------------------------------------------------------------------------
// aive transcript search

/** One place a phrase was found. */
interface Hit {
  media: string;
  file: string;
  /** Source range of the matched words. */
  source: [number, number];
  matched: string;
  /** The segment around it, with its source range. */
  sentence: string;
  sentenceRange: [number, number];
  inEdit: boolean;
  timeline: { clip: string; track: string; from: number; to: number }[];
}

async function runSearch(args: string[], ctx: PluginContext): Promise<CommandResult> {
  const a = ctx.aive;
  const { values, positionals } = parse(a, args, { media: { type: "string" }, timeline: { type: "boolean" }, limit: { type: "string" } }, USAGE);
  if (positionals.length === 0) throw usageError(a, "`aive transcript search` needs a phrase.", USAGE);
  const phrase = positionals.join(" ");
  const words = tokens(phrase);
  if (words.length === 0) throw usageError(a, `"${phrase}" has no words to search for.`, USAGE);
  const limit = numberOption(a, "limit", values.limit, USAGE, { min: 1, integer: true }) ?? 20;
  const { dir, project } = await openEdit(ctx, false);
  const wanted = typeof values.media === "string" ? findMedia(a, project, values.media) : undefined;
  const loaded = await loadTranscripts(ctx, dir, project, wanted);
  const hits: Hit[] = [];
  let similar: { media: string; text: string; source: [number, number] } | undefined;
  for (const m of loaded) {
    const toks = transcriptTokens(m.transcript.words);
    const segOf = segmentOfWords(m.transcript);
    for (const run of findPhrase(toks, words)) {
      const w = m.transcript.words;
      const seg = m.transcript.segments[segOf[run.first]!];
      const source: [number, number] = [w[run.first]!.t0, w[run.last]!.t1];
      const timeline = timelineSpots(a, project, m.id, source[0], source[1], (rc) => !rc.muted);
      hits.push({
        media: m.id,
        file: m.file,
        source,
        matched: w.slice(run.first, run.last + 1).map((x) => x.w).join(" "),
        sentence: seg?.text.replace(/\s+/g, " ").trim() ?? "",
        sentenceRange: seg === undefined ? source : [seg.t0, seg.t1],
        inEdit: timeline.length > 0,
        timeline: timeline.map((s) => ({ clip: s.clip, track: s.track, from: s.from, to: s.to })),
      });
    }
  }
  if (hits.length === 0) {
    for (const m of loaded) {
      const run = closestRun(transcriptTokens(m.transcript.words), words, a.suggest.closest);
      if (run !== undefined) {
        // Shown as the transcript writes it (the matching itself is on the canonical form).
        const written = m.transcript.words.slice(run.first, run.last + 1).map((w) => w.w.replace(/^[^\p{L}\p{N}%]+|[^\p{L}\p{N}%]+$/gu, "")).join(" ");
        similar = { media: m.id, text: written, source: [m.transcript.words[run.first]!.t0, m.transcript.words[run.last]!.t1] };
        break;
      }
    }
  }
  const inTimeline = values.timeline === true;
  // --timeline: only what is still in the edit, in timeline order; otherwise every hit in source order.
  const ordered = inTimeline ? hits.filter((h) => h.inEdit).toSorted((x, y) => x.timeline[0]!.from - y.timeline[0]!.from) : hits;
  const shown = ordered.slice(0, limit);
  const text: string[] = [];
  const space = inTimeline ? "in the edit, TIMELINE time; source time after it" : "SOURCE time; timeline time where the moment is in the edit";
  if (hits.length === 0) {
    text.push(`No match for "${phrase}" in ${loaded.map((m) => m.id).join(", ")}.${similar === undefined ? "" : ` Did you mean "${similar.text}"? (${similar.media} source ${range2(...similar.source)}; run \`aive transcript search "${similar.text}"\`)`}`);
  } else {
    text.push(`${plural(ordered.length, "hit")} for "${phrase}" (${space})${inTimeline && ordered.length < hits.length ? `; ${plural(hits.length - ordered.length, "more hit")} only in source time, not in the edit` : ""}`);
    if (shown.length === 0) text.push("None of them is in the current edit (cut out or never placed); run without --timeline to see them in source time.");
    shown.forEach((h, i) => {
      const where = h.timeline.map((s) => `timeline ${range2(s.from, s.to)} (clip ${s.clip})`).join(", ");
      const src = `${h.media} source ${range2(...h.source)}`;
      const said = `"${h.matched}" · in: "${h.sentence}" (source ${range2(...h.sentenceRange)})`;
      if (inTimeline) text.push(`${i + 1}. ${where} · ${src} · ${said}`);
      else {
        text.push(`${i + 1}. ${src} · ${said}`);
        text.push(h.inEdit ? `   in the edit: ${where}` : "   not in the current edit (cut out or never placed)");
      }
    });
  }
  return {
    data: {
      phrase,
      timeSpace: inTimeline ? "timeline" : "source",
      hits: shown.map((h) => ({ ...h, source: h.source.map(ms), sentenceRange: h.sentenceRange.map(ms), timeline: h.timeline.map((s) => ({ clip: s.clip, track: s.track, from: s.from, to: s.to })) })),
      total: hits.length,
      inEdit: hits.filter((h) => h.inEdit).length,
      ...(similar === undefined ? {} : { didYouMean: similar }),
    },
    text: text.join("\n"),
  };
}

// ---------------------------------------------------------------------------
// command

/** The `aive transcript` command. */
export const transcriptCommand: CliCommand = {
  name: "transcript",
  summary: "Read the words of a media file (source time) or of the edit (--timeline), or search for a spoken phrase.",
  usage: USAGE,
  async run(args, ctx) {
    const [first, ...rest] = args;
    if (first === "help" || first === "--help" || first === "-h") return { data: { usage: USAGE }, text: USAGE };
    if (first === "search") return runSearch(rest, ctx);
    const a = ctx.aive;
    const { values, positionals } = parse(a, args, { range: { type: "string" }, words: { type: "boolean" }, timeline: { type: "boolean" } }, USAGE);
    if (positionals.length > 1) throw usageError(a, "`aive transcript` takes at most one media.", USAGE);
    return values.timeline === true ? showTimeline(ctx, values, positionals[0]) : showSource(ctx, values, positionals[0]);
  },
};
