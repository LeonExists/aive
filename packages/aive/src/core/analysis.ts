/**
 * Per-media analysis store (Phase 2): transcripts, shots, silences and plugin-defined kinds,
 * saved as `.aive/vision/<media-id>/<kind>.json` = `{ meta, data }`. A result is reused only
 * while the media fingerprint and the producing parameters (model, thresholds…) still match,
 * so re-importing or re-indexing unchanged media is free. Times inside are SOURCE seconds.
 */
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { AiveError } from "./errors.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { projectPaths } from "./paths.ts";
import type { Project } from "./types.ts";

/** Well-known kinds; plugins may store their own (lowercase, `[a-z0-9-]+`). */
export type AnalysisKind = "transcript" | "shots" | "silences" | (string & {});

/** What identifies a cached result. */
export interface AnalysisKey {
  /** `media.info.fingerprint` of the analysed media. */
  fingerprint: string;
  /**
   * Parameters that change the result (e.g. `{ model: "base", language: "auto" }`). Plain JSON only (strings, finite
   * numbers, booleans, null, arrays, plain objects): they are compared by key-sorted JSON, so `undefined`, functions,
   * Dates and NaN are not allowed.
   */
  params?: Record<string, unknown>;
}

/** Stored next to the data. */
export interface AnalysisMeta extends AnalysisKey {
  kind: string;
  /** ISO time the result was written. */
  createdAt: string;
  /** Who produced it, e.g. "vision-transcript@1.0.0". */
  producer: string;
}

const KIND_RE = /^[a-z0-9-]+$/;
/** Same pattern as the `id` definition of the project schema. */
const MEDIA_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
/** Names Windows cannot use for files or folders, with or without extension (so `con.json` is bad too). */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** JSON with object keys sorted at every level, so equal parameters compare equal whatever their key order. */
function stableJson(value: unknown): string {
  return JSON.stringify(value ?? {}, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

function checkMediaId(mediaId: string): void {
  if (!MEDIA_ID_RE.test(mediaId) || WINDOWS_RESERVED.test(mediaId)) {
    throw new AiveError("ANALYSIS_BAD_ID", `"${mediaId}" is not a valid media id.`, "Media ids are letters, digits, '_' or '-' and start with a letter, e.g. m1 (not a Windows device name like con or nul).");
  }
}

function checkKind(kind: string): void {
  if (!KIND_RE.test(kind) || WINDOWS_RESERVED.test(kind)) {
    throw new AiveError("ANALYSIS_BAD_KIND", `"${kind}" is not a valid analysis kind.`, "Use lower-case letters, digits and '-', e.g. transcript or scene-scores (not a Windows device name like con or nul).");
  }
}

/** `<project>/.aive/vision/<media-id>/` (not created). Throws ANALYSIS_BAD_ID for an id that is not a valid media id. */
export function analysisDir(projectDir: string, mediaId: string): string {
  checkMediaId(mediaId);
  return path.join(projectPaths(projectDir).dot, "vision", mediaId);
}

/**
 * The stored `{ meta, data }` of one kind, or null when the file is missing (ENOENT), unparsable or of another kind.
 * Other read errors (permissions, a folder in its place…) are real problems and throw.
 */
async function readStored(projectDir: string, mediaId: string, kind: string): Promise<{ meta: AnalysisMeta; data: unknown } | null> {
  checkKind(kind);
  const file = path.join(analysisDir(projectDir, mediaId), `${kind}.json`);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const doc = JSON.parse(text) as { meta?: AnalysisMeta; data?: unknown } | null;
    const meta = doc?.meta;
    if (meta === undefined || meta === null || typeof meta !== "object" || meta.kind !== kind || typeof meta.fingerprint !== "string" || doc === null || !("data" in doc)) return null;
    return { meta, data: doc.data };
  } catch {
    return null;
  }
}

/** The cached data, or null when missing, unreadable or stale (fingerprint or params differ). Never throws for a missing file. */
export async function readAnalysis<T>(projectDir: string, mediaId: string, kind: AnalysisKind, key: AnalysisKey): Promise<T | null> {
  const stored = await readStored(projectDir, mediaId, kind);
  if (stored === null) return null;
  if (stored.meta.fingerprint !== key.fingerprint || stableJson(stored.meta.params) !== stableJson(key.params)) return null;
  return stored.data as T;
}

/**
 * The newest stored result whose fingerprint matches, whatever parameters it was made with (for readers that only
 * care that the media is the same, e.g. "is there a transcript at all?"). Null when missing or for another fingerprint.
 */
export async function readLatestAnalysis<T>(projectDir: string, mediaId: string, kind: AnalysisKind, fingerprint: string): Promise<{ data: T; meta: AnalysisMeta } | null> {
  const stored = await readStored(projectDir, mediaId, kind);
  if (stored === null || stored.meta.fingerprint !== fingerprint) return null;
  return { data: stored.data as T, meta: stored.meta };
}

/** Atomically write a result with its meta (`kind` and `createdAt` are filled in). */
export async function writeAnalysis(projectDir: string, mediaId: string, kind: AnalysisKind, data: unknown, meta: AnalysisKey & { producer: string }): Promise<void> {
  checkKind(kind);
  const full: AnalysisMeta = { kind, fingerprint: meta.fingerprint, params: meta.params ?? {}, producer: meta.producer, createdAt: new Date().toISOString() };
  await writeFileAtomic(path.join(analysisDir(projectDir, mediaId), `${kind}.json`), `${JSON.stringify({ meta: full, data })}\n`);
}

/** Removes a stored result (no error when there is none), e.g. before replacing files it refers to. */
export async function deleteAnalysis(projectDir: string, mediaId: string, kind: AnalysisKind): Promise<void> {
  checkKind(kind);
  await rm(path.join(analysisDir(projectDir, mediaId), `${kind}.json`), { force: true });
}

/**
 * State of the given kinds for every media of the project (for `aive vision status`, doctor and archive):
 * "missing" = no usable file, "stale" = written for another fingerprint than the media's current one,
 * "fresh" = matches. Parameters are not compared here (the caller knows them; use {@link readAnalysis}).
 */
export async function analysisStatus(projectDir: string, project: Project, kinds: readonly AnalysisKind[]): Promise<{ media: string; kind: string; state: "fresh" | "stale" | "missing"; createdAt?: string }[]> {
  const out: { media: string; kind: string; state: "fresh" | "stale" | "missing"; createdAt?: string }[] = [];
  for (const [id, ref] of Object.entries(project.media)) {
    for (const kind of kinds) {
      const stored = await readStored(projectDir, id, kind);
      if (stored === null) out.push({ media: id, kind, state: "missing" });
      else out.push({ media: id, kind, state: stored.meta.fingerprint === ref.info?.fingerprint ? "fresh" : "stale", createdAt: stored.meta.createdAt });
    }
  }
  return out;
}
