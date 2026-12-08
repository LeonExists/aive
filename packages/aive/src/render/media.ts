/**
 * Media facts for one render: the file to decode, its identity (part of every cache key) and its
 * probed info, checked against the file on disk before anything is planned.
 *
 * A source file that changed since import (its fingerprint differs from `info.fingerprint`) is
 * re-probed and the fresh info is used for the whole render (timeline, decoding, audio). When the
 * project decodes a normalized copy of that file instead, the copy is stale: the render fails with
 * MEDIA_CHANGED and asks for a re-import.
 */
import { stat } from "node:fs/promises";
import { AiveError } from "../core/errors.ts";
import { resolveMediaPath } from "../core/media-path.ts";
import type { MediaInfo, MediaRef, Project } from "../core/types.ts";
import { pictureSource, type PictureSource } from "../compositor/frames.ts";
import { fingerprint } from "../engine/fingerprint.ts";
import { probe } from "../engine/probe.ts";

/** What the renderer knows about one media file. */
export interface MediaFacts {
  id: string;
  /** Absolute path of the file that is decoded (the normalized copy when there is one). */
  file: string;
  /** Identity of that file for cache keys: fingerprint, size and modification time. */
  identity: string;
  /** Probed info of that file. */
  info: MediaInfo;
  /** Video stream facts for the compositor. */
  picture(): Promise<PictureSource>;
}

/** Looks up media facts by media id. */
export type MediaLookup = (mediaId: string, clipId: string) => Promise<MediaFacts>;

/** True when the stored info has what the renderer needs. */
const complete = (info: MediaInfo | undefined): info is MediaInfo =>
  info !== undefined && typeof info.duration === "number" && typeof info.hasAudio === "boolean" && typeof info.startTime === "number" &&
  (!info.hasAudio || typeof info.channels === "number");

/** The original file of a ref that decodes a normalized copy; undefined when it is gone (then it cannot be checked). */
function originalOf(projectDir: string, ref: MediaRef): string | undefined {
  try {
    return resolveMediaPath(projectDir, { path: ref.path }, "source");
  } catch {
    return undefined;
  }
}

/** One media file, checked against its stored info. */
async function check(projectDir: string, id: string, ref: MediaRef): Promise<{ file: string; identity: string; info: MediaInfo }> {
  const file = resolveMediaPath(projectDir, ref, "source");
  const [fp, st] = await Promise.all([fingerprint(file), stat(file)]);
  const identity = `${fp}|${st.size}|${st.mtimeMs}`;
  const stored = ref.info?.fingerprint;
  let changed = false;
  if (stored) {
    const original = ref.normalized === undefined ? file : originalOf(projectDir, ref);
    if (original !== undefined) changed = (original === file ? fp : await fingerprint(original)) !== stored;
  }
  if (changed && ref.normalized !== undefined) {
    throw new AiveError("MEDIA_CHANGED", `Media "${id}" (${ref.path}) changed on disk since it was imported.`,
      `Run \`aive import ${ref.path}\` again so aive rebuilds its copy, then render again.`, { media: id, path: ref.path });
  }
  const info = !changed && complete(ref.info) ? ref.info : await probe(file, { fingerprint: changed ? fp : (stored || fp) });
  return { file, identity, info };
}

/**
 * Checks every media file the tracks use and returns the project to render (with fresh info for
 * files that changed since import) plus a lookup of the media facts.
 * @throws AiveError MEDIA_UNKNOWN (a clip names a media id the project lacks), MEDIA_NOT_FOUND,
 *   MEDIA_CHANGED, probe errors.
 */
export async function prepareMedia(projectDir: string, project: Project): Promise<{ project: Project; media: MediaLookup }> {
  const used = new Map<string, string>(); // media id → first clip using it
  for (const track of project.tracks) {
    if (track.kind === "graphics") continue;
    for (const clip of track.clips) {
      if (!project.media[clip.media]) {
        throw new AiveError("MEDIA_UNKNOWN", `Clip "${clip.id}" uses media "${clip.media}", which the project does not list.`,
          "Import the media (`aive import`) or fix the clip's media id.", { clip: clip.id, media: clip.media });
      }
      if (!used.has(clip.media)) used.set(clip.media, clip.id);
    }
  }
  const checked = new Map(await Promise.all([...used.keys()].map(async (id) => [id, await check(projectDir, id, project.media[id]!)] as const)));
  const media = { ...project.media };
  for (const [id, c] of checked) if (c.info !== project.media[id]!.info) media[id] = { ...project.media[id]!, info: c.info };
  const effective: Project = { ...project, media };
  const pictures = new Map<string, Promise<PictureSource>>();
  const lookup: MediaLookup = async (mediaId, clipId) => {
    const c = checked.get(mediaId);
    if (!c) {
      throw new AiveError("MEDIA_UNKNOWN", `Clip "${clipId}" uses media "${mediaId}", which the project does not list.`,
        "Import the media (`aive import`) or fix the clip's media id.", { clip: clipId, media: mediaId });
    }
    return {
      id: mediaId, file: c.file, identity: c.identity, info: c.info,
      picture: () => {
        let p = pictures.get(mediaId);
        if (!p) pictures.set(mediaId, (p = pictureSource(effective, mediaId, c.file)));
        return p;
      },
    };
  };
  return { project: effective, media: lookup };
}
