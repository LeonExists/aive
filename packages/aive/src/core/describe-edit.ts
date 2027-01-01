/**
 * Changelog text for edits made by hand in `project.aive.json`: a short structural "what" computed by
 * diffing the previous version with the current file, e.g. `Manual edit: c2.at 9→10; c3 added on v1; output.fps 30→25`.
 */
import { readProjectRaw } from "./project.ts";
import { currentVersion, readVersion, saveVersion, type Version } from "./versions.ts";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** Value as shown in `a→b`: primitives plain, `unset` for a missing value, `…` for objects and arrays. */
const show = (v: unknown): string => (v === undefined ? "unset" : isObj(v) || Array.isArray(v) ? "…" : String(v));
const byId = (list: unknown): Map<string, Obj> => new Map((Array.isArray(list) ? list : []).filter(isObj).map((o) => [String(o["id"]), o]));

/** Changes of the fields of one object (keys in `skip` are left out): `prefix.key a→b`, or `prefix.key changed` for nested values. */
function fieldChanges(prefix: string, a: Obj, b: Obj, skip: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (skip.includes(key) || same(a[key], b[key])) continue;
    const nested = isObj(a[key]) || Array.isArray(a[key]) || isObj(b[key]) || Array.isArray(b[key]);
    out.push(nested ? `${prefix}.${key} changed` : `${prefix}.${key} ${show(a[key])}→${show(b[key])}`);
  }
  return out;
}

/** Every clip or graphics item by id, with the id of the track it sits on. */
function entries(project: Obj): Map<string, { track: string; node: Obj }> {
  const out = new Map<string, { track: string; node: Obj }>();
  for (const [trackId, track] of byId(project["tracks"])) {
    for (const node of [...byId(track["clips"]).values(), ...byId(track["items"]).values()]) out.set(String(node["id"]), { track: trackId, node });
  }
  return out;
}

/** Plain list of the structural changes between two project documents (empty when equal). */
export function projectChanges(before: unknown, after: unknown): string[] {
  if (!isObj(before) || !isObj(after)) return [];
  const out: string[] = [];
  const [ta, tb] = [byId(before["tracks"]), byId(after["tracks"])];
  for (const id of tb.keys()) if (!ta.has(id)) out.push(`track ${id} added`);
  for (const id of ta.keys()) if (!tb.has(id)) out.push(`track ${id} removed`);
  for (const [id, track] of tb) {
    const old = ta.get(id);
    if (old) out.push(...fieldChanges(id, old, track, ["id", "clips", "items"]));
  }

  const [ca, cb] = [entries(before), entries(after)];
  for (const [id, now] of cb) {
    const old = ca.get(id);
    if (!old) {
      out.push(`${id} added on ${now.track}`);
      continue;
    }
    if (old.track !== now.track) out.push(`${id}.track ${old.track}→${now.track}`);
    out.push(...fieldChanges(id, old.node, now.node, ["id"]));
  }
  for (const [id, old] of ca) if (!cb.has(id)) out.push(`${id} removed from ${old.track}`);

  const [ma, mb] = [isObj(before["media"]) ? before["media"] : {}, isObj(after["media"]) ? after["media"] : {}];
  for (const id of Object.keys(mb)) if (!(id in ma)) out.push(`media ${id} added`);
  for (const id of Object.keys(ma)) if (!(id in mb)) out.push(`media ${id} removed`);
  for (const id of Object.keys(mb)) if (id in ma && !same(ma[id], mb[id])) out.push(`media ${id} changed`);

  const [oa, ob] = [isObj(before["output"]) ? before["output"] : {}, isObj(after["output"]) ? after["output"] : {}];
  out.push(...fieldChanges("output", oa, ob));

  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (["output", "tracks", "media"].includes(key) || same(before[key], after[key])) continue;
    out.push(isObj(before[key]) || isObj(after[key]) || Array.isArray(before[key]) || Array.isArray(after[key]) ? `${key} changed` : `${key} ${show(before[key])}→${show(after[key])}`);
  }
  return out;
}

/** Longest changelog line, in characters, before the rest is summarised as "…and N more". */
const MAX_CHARS = 200;

/** `Manual edit: a; b; …and N more` for the changes between two project documents (capped at about 200 characters). */
export function describeManualEdit(before: unknown, after: unknown): string {
  const changes = projectChanges(before, after);
  if (changes.length === 0) return "Manual edit of project file (formatting only)";
  const head = "Manual edit: ";
  let shown = 1;
  while (shown < changes.length && head.length + changes.slice(0, shown + 1).join("; ").length <= MAX_CHARS) shown++;
  const rest = changes.length - shown;
  return `${head}${changes.slice(0, shown).join("; ")}${rest > 0 ? `; …and ${rest} more` : ""}`;
}

/** {@link describeManualEdit} for the project file against its latest saved version; the generic text when that cannot be read. */
export async function manualEditMessage(dir: string): Promise<string> {
  try {
    const latest = await currentVersion(dir);
    if (!latest) return "Manual edit of project file";
    return describeManualEdit(JSON.parse(await readVersion(dir, latest.n)) as unknown, await readProjectRaw(dir));
  } catch {
    return "Manual edit of project file";
  }
}

/**
 * Saves a version when the project file was edited by hand since the last one (null when unchanged). Without a
 * `message` the changelog line says what changed (`Manual edit: c2.at 9→10; c3 added on v1`). Does not validate.
 */
export async function saveManualEdit(dir: string, message?: string, why?: string): Promise<Version | null> {
  return saveVersion(dir, { message: message ?? (await manualEditMessage(dir)), ...(why === undefined ? {} : { why }), source: "auto" });
}
