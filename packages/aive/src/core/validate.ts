/**
 * Project validator (SPEC.md §3.2): JSON Schema (Ajv 2020-12) + semantic checks + plugin
 * delegation. Output is written for Claude: every issue has a path, a problem and a fix.
 */
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import { AiveError } from "./errors.ts";
import { migrate, parseVersion } from "./migrate.ts";
import projectSchema from "./schema/project.schema.json" with { type: "json" };
import { closest, didYouMean } from "./suggest.ts";
import { formatTime } from "./timeline.ts";
import { SCHEMA_VERSION, type Clip, type GraphicsItem, type Issue, type Project } from "./types.ts";

/** A plugin as seen by the validator: its block schema and/or extra project checks. */
export interface PluginValidator {
  name: string;
  /** JSON Schema for this plugin's blocks (`{ "plugin": "<name>", … }`). */
  schema?: object;
  /** Extra checks on the whole project; their issues are merged into the result. */
  validate?(project: Project): Issue[] | Promise<Issue[]>;
}

/** Outcome of {@link validateProject}. `project` is set when `ok`. */
export interface ValidationResult {
  ok: boolean;
  errors: Issue[];
  warnings: Issue[];
  project?: Project;
}

type Seg = string | number;
type Schema = Record<string, unknown>;

/** Tolerance (seconds) for comparing times. */
const EPS = 1e-6;
/** Allowed overshoot of `out` past the media duration (ms precision). */
const DURATION_SLACK = 0.001;

// ---------------------------------------------------------------- paths and wording

/** `["tracks", 0, "clips", 1, "out"]` -> `tracks[0].clips[1].out`; empty -> `(root)`. */
function formatPath(segs: readonly Seg[]): string {
  if (segs.length === 0) return "(root)";
  let out = "";
  for (const s of segs) {
    if (typeof s === "number") out += `[${s}]`;
    else if (/^[A-Za-z_$][\w$-]*$/.test(s)) out += out === "" ? s : `.${s}`;
    else out += `[${JSON.stringify(s)}]`;
  }
  return out;
}

/** Splits a JSON pointer (`/tracks/0/clips`) into segments, numbers for array indexes. */
function parsePointer(pointer: string): Seg[] {
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"))
    .map((p) => (/^\d+$/.test(p) ? Number(p) : p));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Short human description of a value for "got X" phrases. */
function describeValue(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  if (typeof v === "object") return "an object";
  if (typeof v === "string") return `the string ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v)}`;
  return `${typeof v === "number" ? "the number" : "the boolean"} ${String(v)}`;
}

/** Follows a local `$ref` (`#/$defs/x`) in `root`. */
function deref(s: unknown, root: Schema): Schema {
  let cur = isRecord(s) ? s : {};
  for (let i = 0; i < 8 && typeof cur["$ref"] === "string"; i++) {
    const ref = cur["$ref"] as string;
    if (!ref.startsWith("#/")) break;
    let node: unknown = root;
    for (const part of parsePointer(ref.slice(1))) node = isRecord(node) ? node[String(part)] : undefined;
    if (!isRecord(node)) break;
    cur = node;
  }
  return cur;
}

/** Plain-language description of what a schema accepts, e.g. "a number >= 0". */
function describeSchema(schema: unknown, root: Schema): string {
  const s = deref(schema, root);
  if (typeof s["description"] === "string") return s["description"];
  if (Array.isArray(s["enum"])) return `one of ${s["enum"].map((v) => JSON.stringify(v)).join(", ")}`;
  if ("const" in s) return JSON.stringify(s["const"]);
  const type = Array.isArray(s["type"]) ? s["type"].join(" or ") : typeof s["type"] === "string" ? s["type"] : "a value";
  const bounds: string[] = [];
  if (typeof s["minimum"] === "number") bounds.push(`>= ${s["minimum"]}`);
  if (typeof s["exclusiveMinimum"] === "number") bounds.push(`> ${s["exclusiveMinimum"]}`);
  if (typeof s["maximum"] === "number") bounds.push(`<= ${s["maximum"]}`);
  const article = /^[aeiou]/.test(type) ? "an" : "a";
  return `${type === "a value" ? type : `${article} ${type}`}${bounds.length ? ` ${bounds.join(" and ")}` : ""}`;
}

// ---------------------------------------------------------------- Ajv

const makeAjv = (strict: boolean): Ajv2020 => new Ajv2020({ allErrors: true, verbose: true, strict, allowUnionTypes: true });

let coreValidator: ValidateFunction | undefined;
const pluginValidators = new WeakMap<object, ValidateFunction | Error>();

/** The compiled core schema (compiled once per process). */
function getCoreValidator(): ValidateFunction {
  coreValidator ??= makeAjv(true).compile(projectSchema);
  return coreValidator;
}

/** Compiles (and caches by schema object) a plugin's schema; returns the compile error instead of throwing. */
function getPluginValidator(schema: object): ValidateFunction | Error {
  let v = pluginValidators.get(schema);
  if (v === undefined) {
    try {
      // Plugins may declare draft-07/2019-09; Ajv2020 only knows 2020-12, and the keyword is irrelevant here.
      const { $schema: _ignored, ...rest } = schema as Record<string, unknown>;
      v = makeAjv(false).compile(rest);
    } catch (err) {
      v = err instanceof Error ? err : new Error(String(err));
    }
    pluginValidators.set(schema, v);
  }
  return v;
}

function makeIssue(severity: Issue["severity"], path: readonly Seg[], problem: string, fix: string, source = "core"): Issue {
  return { path: formatPath(path), problem, fix, severity, source };
}

/** Turns one Ajv error into an Issue, or undefined for pure plumbing errors (`if`, `propertyNames`). */
function convertAjvError(e: ErrorObject, base: readonly Seg[], root: Schema, source: string): Issue | undefined {
  const segs = [...base, ...parsePointer(e.instancePath)];
  const parent = (e.parentSchema ?? {}) as Schema;
  const params = e.params as Record<string, unknown>;
  const err = (path: readonly Seg[], problem: string, fix: string): Issue => makeIssue("error", path, problem, fix, source);
  const here = formatPath(segs);

  switch (e.keyword) {
    case "if":
    case "propertyNames":
      return undefined;
    case "required": {
      const field = String(params["missingProperty"]);
      const props = isRecord(parent["properties"]) ? parent["properties"] : {};
      const expect = Object.hasOwn(props, field) ? ` (${describeSchema(props[field], root)})` : "";
      const where = segs.length === 0 ? "the top level of the project" : here;
      return err(segs, `missing required field \`${field}\``, `Add \`"${field}"\`${expect} to ${where}.`);
    }
    case "additionalProperties": {
      const prop = String(params["additionalProperty"]);
      const allowed = isRecord(parent["properties"]) ? Object.keys(parent["properties"]) : [];
      const near = closest(prop, allowed);
      const list = allowed.length ? ` Allowed fields: ${allowed.join(", ")}.` : "";
      return err(
        [...segs, prop],
        `unknown field \`${prop}\``,
        near ? `Rename \`${prop}\` to \`${near}\`, or remove it.${list}` : `Remove \`${prop}\`.${list}`,
      );
    }
    case "type": {
      const expected = Array.isArray(params["type"]) ? params["type"].join(" or ") : String(params["type"]);
      return err(segs, `must be of type ${expected}, but is ${describeValue(e.data)}`, `Change the value to ${describeSchema(parent, root)}.`);
    }
    case "enum": {
      const allowed = (params["allowedValues"] as unknown[]).map((v) => JSON.stringify(v));
      const dym = typeof e.data === "string" ? didYouMean(e.data, (params["allowedValues"] as unknown[]).map(String)) : "";
      return err(segs, `${JSON.stringify(e.data)} is not an allowed value`, `Use one of: ${allowed.join(", ")}.${dym}`);
    }
    case "const":
      return err(segs, `must be ${JSON.stringify(params["allowedValue"])}, but is ${JSON.stringify(e.data)}`, `Set it to ${JSON.stringify(params["allowedValue"])}.`);
    case "minimum":
    case "maximum":
    case "exclusiveMinimum":
    case "exclusiveMaximum": {
      const lower = e.keyword.endsWith("inimum");
      const strict = e.keyword.startsWith("exclusive");
      const op = lower ? (strict ? ">" : ">=") : strict ? "<" : "<=";
      return err(segs, `${String(e.data)} is too ${lower ? "small" : "large"}; it must be ${op} ${String(params["limit"])}`, `Use a value ${op} ${String(params["limit"])}.`);
    }
    case "minLength":
    case "minItems":
      return err(segs, `is too short (minimum ${String(params["limit"])})`, `Provide at least ${String(params["limit"])} ${e.keyword === "minItems" ? "item(s)" : "character(s)"}.`);
    case "maxLength":
    case "maxItems":
      return err(segs, `is too long (maximum ${String(params["limit"])})`, `Shorten it to at most ${String(params["limit"])} ${e.keyword === "maxItems" ? "item(s)" : "character(s)"}.`);
    case "pattern": {
      const name = (e as ErrorObject & { propertyName?: string }).propertyName;
      const value = name ?? e.data;
      const target = name === undefined ? segs : [...segs, name];
      const expect = typeof parent["description"] === "string" ? parent["description"] : `a value matching /${String(params["pattern"])}/`;
      return err(target, `${JSON.stringify(value)} is not in the required format`, `Use ${expect}.`);
    }
    default:
      return err(segs, e.message ?? `fails the "${e.keyword}" rule`, `Change the value so that it satisfies the "${e.keyword}" rule of the schema.`);
  }
}

/** Field pairs that people mix up between track kinds: wrong name -> right name. */
const FIELD_RENAMES: Record<string, string> = { items: "clips", clips: "items" };

/**
 * Converts all Ajv errors. Drops plumbing errors and duplicates, collapses everything under a
 * failed oneOf/anyOf/not into one issue, and turns "unknown `items` + missing `clips`" into one rename hint.
 */
function convertAjvErrors(errors: ErrorObject[] | null | undefined, base: readonly Seg[], root: Schema, source: string): Issue[] {
  const all = errors ?? [];
  const collapsed = all.filter((e) => e.keyword === "oneOf" || e.keyword === "anyOf" || e.keyword === "not");
  const underCollapsed = (e: ErrorObject): boolean =>
    collapsed.some((c) => c !== e && e.schemaPath.startsWith(`${c.schemaPath}/`) && e.instancePath.startsWith(c.instancePath));
  const renames = new Map<string, string>(); // "instancePath|missing" -> wrong field
  if (source === "core") {
    for (const e of all) {
      const p = e.keyword === "additionalProperties" ? String((e.params as Record<string, unknown>)["additionalProperty"]) : undefined;
      const right = p !== undefined && Object.hasOwn(FIELD_RENAMES, p) ? FIELD_RENAMES[p] : undefined;
      if (p !== undefined && right !== undefined) {
        const missing = all.some((m) => m.keyword === "required" && m.instancePath === e.instancePath && (m.params as Record<string, unknown>)["missingProperty"] === right);
        if (missing) renames.set(`${e.instancePath}|${right}`, p);
      }
    }
  }
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const e of all) {
    if (underCollapsed(e)) continue;
    let issue: Issue | undefined;
    const params = e.params as Record<string, unknown>;
    if (e.keyword === "required" && renames.has(`${e.instancePath}|${String(params["missingProperty"])}`)) continue;
    if (e.keyword === "additionalProperties" && renames.get(`${e.instancePath}|${FIELD_RENAMES[String(params["additionalProperty"])] ?? ""}`) === params["additionalProperty"]) {
      const wrong = String(params["additionalProperty"]);
      const right = FIELD_RENAMES[wrong]!;
      issue = makeIssue(
        "error",
        [...base, ...parsePointer(e.instancePath), wrong],
        `unknown field \`${wrong}\`: ${wrong === "items" ? "only graphics tracks have `items`" : "graphics tracks hold `items`, not `clips`"}`,
        `Rename \`${wrong}\` to \`${right}\`${wrong === "items" ? " (video and audio tracks hold `clips`)" : " (or change the track kind to a video or audio track)"}.`,
        source,
      );
    } else if (collapsed.includes(e)) {
      const form = source === "core" ? "allowed form" : `allowed form of the ${source} block`;
      const multi = e.keyword === "oneOf" && Array.isArray(params["passingSchemas"]);
      issue = makeIssue(
        "error",
        [...base, ...parsePointer(e.instancePath)],
        e.keyword === "not" ? `matches a form that is not allowed` : multi ? `matches more than one ${form}; it must match exactly one` : `does not match any ${form}`,
        `Change it to match one of the forms described in the ${source === "core" ? "project" : source} schema or skill.`,
        source,
      );
    } else {
      issue = convertAjvError(e, base, root, source);
    }
    if (issue === undefined) continue;
    const key = `${issue.path}|${issue.problem}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

// ---------------------------------------------------------------- semantic checks

const fmtT = (n: number): string => `${Number(n.toFixed(3))}s`;
const fmtRange = (a: number, b: number): string => `${fmtT(a)}-${fmtT(b)}`;

/** A plugin-owned block found in the project, with where it lives. */
interface Block {
  path: Seg[];
  plugin: string;
  data: Record<string, unknown>;
}

function collectBlocks(project: Project): Block[] {
  const blocks: Block[] = [];
  project.tracks.forEach((track, ti) => {
    if (track.kind === "graphics") {
      track.items.forEach((item, ii) => blocks.push({ path: ["tracks", ti, "items", ii], plugin: item.plugin, data: item }));
    } else {
      track.clips.forEach((clip, ci) =>
        clip.effects?.forEach((fx, ei) => blocks.push({ path: ["tracks", ti, "clips", ci, "effects", ei], plugin: fx.plugin, data: fx })),
      );
    }
  });
  if (project.captions) blocks.push({ path: ["captions"], plugin: project.captions.plugin, data: project.captions });
  return blocks;
}

function checkOutput(project: Project, issues: Issue[]): void {
  for (const dim of ["width", "height"] as const) {
    const v = project.output[dim];
    if (v % 2 !== 0) {
      issues.push(makeIssue("error", ["output", dim], `${dim} ${v} is odd, but H.264 needs even frame sizes`, `Round it to an even number, e.g. ${v + 1}.`));
    }
  }
}

function checkIds(project: Project, issues: Issue[]): void {
  const seen = new Map<string, string>();
  const claim = (id: string, path: Seg[]): void => {
    const first = seen.get(id);
    if (first === undefined) {
      seen.set(id, formatPath(path));
      return;
    }
    let n = 2;
    while (seen.has(`${id}_${n}`)) n++;
    issues.push(makeIssue("error", [...path, "id"], `id "${id}" is already used by ${first}; ids must be unique across the whole project`, `Rename this one to a free id such as "${id}_${n}".`));
  };
  project.tracks.forEach((track, ti) => {
    claim(track.id, ["tracks", ti]);
    if (track.kind === "graphics") track.items.forEach((item: GraphicsItem, ii) => claim(item.id, ["tracks", ti, "items", ii]));
    else track.clips.forEach((clip, ci) => claim(clip.id, ["tracks", ti, "clips", ci]));
  });
}

/** A clip's occupied timeline range, when it can be computed. */
interface Placed {
  id: string;
  /** Index of the clip in its track. */
  index: number;
  start: number;
  end: number;
}

function checkClips(project: Project, issues: Issue[]): void {
  const mediaIds = Object.keys(project.media);
  project.tracks.forEach((track, ti) => {
    if (track.kind === "graphics") {
      track.items.forEach((item, ii) => {
        if (!(item.dur > 0)) {
          issues.push(makeIssue("error", ["tracks", ti, "items", ii, "dur"], `dur ${String(item.dur)} is not positive`, "Set dur to a duration in seconds greater than 0."));
        }
      });
      return;
    }
    const placed: Placed[] = [];
    track.clips.forEach((clip: Clip, ci) => {
      const base: Seg[] = ["tracks", ti, "clips", ci];
      const media = Object.hasOwn(project.media, clip.media) ? project.media[clip.media] : undefined;
      if (media === undefined) {
        issues.push(
          makeIssue(
            "error",
            [...base, "media"],
            `references unknown media "${clip.media}"`,
            `Use one of the existing media ids (${mediaIds.join(", ") || "none defined"}) or add "${clip.media}" under "media".${didYouMean(clip.media, mediaIds)}`,
          ),
        );
      }
      const inPoint = clip.in ?? 0;
      let bad = false;
      if (clip.out !== undefined && clip.out <= inPoint) {
        bad = true;
        issues.push(makeIssue("error", [...base, "out"], `out ${formatTime(clip.out)} must be greater than in ${formatTime(inPoint)}`, `Set out above ${formatTime(inPoint)}, or lower in below ${formatTime(clip.out)}.`));
      }
      const info = media?.info;
      if (info !== undefined) {
        if (inPoint >= info.duration) {
          bad = true;
          issues.push(makeIssue("error", [...base, "in"], `in ${formatTime(inPoint)} is not before the media's end ${formatTime(info.duration)} (media "${clip.media}")`, `Use an in-point below ${formatTime(info.duration)}.`));
        }
        if (clip.out !== undefined && clip.out > info.duration + DURATION_SLACK) {
          bad = true;
          issues.push(makeIssue("error", [...base, "out"], `out ${formatTime(clip.out)} is past the media's end ${formatTime(info.duration)} (media "${clip.media}")`, `Use an out-point of at most ${formatTime(info.duration)}.`));
        }
        if (track.kind === "video" && !info.hasVideo) {
          issues.push(makeIssue("error", [...base, "media"], `media "${clip.media}" has no video stream but is on video track "${track.id}"`, "Move the clip to an audio track, or use a media file that contains video."));
        }
        if (track.kind === "audio" && !info.hasAudio) {
          issues.push(makeIssue("warning", [...base, "media"], `media "${clip.media}" has no audio stream but is on audio track "${track.id}"; the clip will be silent`, "Use a media file that contains audio, or remove the clip."));
        }
      }
      const end = clip.out ?? info?.duration;
      if (clip.out === undefined && info === undefined && media !== undefined) {
        issues.push(
          makeIssue(
            "warning",
            base,
            `clip has no \`out\` and media "${clip.media}" has no \`info\`, so its duration is unknown until import`,
            "Run `aive import` on the media so its duration is probed, or set `out` explicitly.",
          ),
        );
      }
      if (!bad && end !== undefined && end > inPoint) placed.push({ id: clip.id, index: ci, start: clip.at, end: clip.at + (end - inPoint) });
    });
    checkTrackLayout(track.id, track.kind === "video", placed, ti, issues);
  });
}

/** Overlap (error) and gap (warning, video only) detection on one track. */
function checkTrackLayout(trackId: string, isVideo: boolean, placed: Placed[], ti: number, issues: Issue[]): void {
  const sorted = [...placed].sort((a, b) => a.start - b.start);
  let prev: Placed | undefined;
  for (const cur of sorted) {
    if (prev !== undefined) {
      const path: Seg[] = ["tracks", ti, "clips", cur.index, "at"];
      if (cur.start < prev.end - EPS) {
        issues.push(
          makeIssue(
            "error",
            path,
            `clip ${cur.id} (${fmtRange(cur.start, cur.end)}) overlaps clip ${prev.id} (${fmtRange(prev.start, prev.end)}) on track ${trackId}`,
            `Move ${cur.id} to at >= ${fmtT(prev.end)}, shorten ${prev.id}, or put one of them on another track.`,
          ),
        );
      } else if (isVideo && cur.start > prev.end + EPS) {
        issues.push(
          makeIssue(
            "warning",
            path,
            `gap of ${fmtT(cur.start - prev.end)} between clip ${prev.id} and clip ${cur.id} on track ${trackId}; it renders as background colour`,
            `Move ${cur.id} to at = ${fmtT(prev.end)} to close the gap, or leave it if the gap is intended.`,
          ),
        );
      }
    }
    if (prev === undefined || cur.end > prev.end) prev = cur;
  }
}

/** Problem and fix text for a block whose plugin is not enabled: installed but disabled, or not installed at all. */
function unknownPluginIssue(name: string, enabled: Iterable<string>, disabled: readonly string[]): { problem: string; fix: string } {
  if (disabled.includes(name)) {
    return { problem: `plugin "${name}" is installed but disabled`, fix: `Enable it: \`aive plugins enable ${name}\`.` };
  }
  const near = closest(name, [...enabled, ...disabled]);
  return {
    problem: `plugin "${name}" is not installed`,
    fix: `${near ? `Did you mean \`${near}\`? Otherwise no` : "No"} plugin named ${name} is installed. It may arrive in a later phase; remove the block for now.`,
  };
}

async function checkPlugins(project: Project, plugins: PluginValidator[], disabled: readonly string[], issues: Issue[]): Promise<void> {
  const byName = new Map(plugins.map((p) => [p.name, p]));
  for (const block of collectBlocks(project)) {
    const plugin = byName.get(block.plugin);
    if (plugin === undefined) {
      const { problem, fix } = unknownPluginIssue(block.plugin, byName.keys(), disabled);
      issues.push(makeIssue("error", [...block.path, "plugin"], problem, fix));
      continue;
    }
    if (plugin.schema === undefined) continue;
    const validator = getPluginValidator(plugin.schema);
    if (validator instanceof Error) {
      issues.push(makeIssue("error", block.path, `the schema of plugin "${plugin.name}" cannot be compiled: ${validator.message}`, "This is a plugin bug: fix or reinstall the plugin.", plugin.name));
      continue;
    }
    if (!validator(block.data)) {
      let errors = validator.errors;
      // `plugin` is the core's namespacing field: a schema with additionalProperties:false that
      // does not list it must not make users remove it, so re-check the block without it.
      if (errors?.some((e) => e.keyword === "additionalProperties" && e.instancePath === "" && (e.params as Record<string, unknown>)["additionalProperty"] === "plugin")) {
        const rest: Record<string, unknown> = { ...(block.data as Record<string, unknown>) };
        delete rest["plugin"];
        errors = validator(rest) ? null : validator.errors;
      }
      issues.push(...convertAjvErrors(errors, block.path, plugin.schema as Schema, plugin.name));
    }
  }
  for (const plugin of plugins) {
    if (plugin.validate === undefined) continue;
    try {
      for (const issue of await plugin.validate(project)) issues.push({ ...issue, source: issue.source || plugin.name });
    } catch (err) {
      issues.push(makeIssue("error", [], `validate hook of plugin "${plugin.name}" failed: ${err instanceof Error ? err.message : String(err)}`, "This is a plugin bug: fix or reinstall the plugin.", plugin.name));
    }
  }
}

// ---------------------------------------------------------------- public API

function result(issues: Issue[], project?: Project): ValidationResult {
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return errors.length === 0 && project !== undefined ? { ok: true, errors, warnings, project } : { ok: false, errors, warnings };
}

/**
 * Validates a parsed project document: version/migration, JSON Schema, semantic checks,
 * then each plugin's schema and `validate` hook. Never throws for bad input.
 * `disabledPlugins` names installed plugins that are switched off: a block of one gets the "enable it" fix,
 * a block of any other unknown plugin the "not installed" fix.
 */
export async function validateProject(doc: unknown, opts: { plugins?: PluginValidator[]; disabledPlugins?: string[] } = {}): Promise<ValidationResult> {
  const plugins = opts.plugins ?? [];
  if (!isRecord(doc)) {
    return result([makeIssue("error", [], `the project must be a JSON object, but is ${describeValue(doc)}`, `Make the file a JSON object like {"aive": "${SCHEMA_VERSION}", "output": {…}, "media": {}, "tracks": []}.`)]);
  }
  const issues: Issue[] = [];
  let working: unknown = doc;
  if (parseVersion(doc["aive"]) !== undefined) {
    try {
      const migrated = migrate(doc);
      working = migrated.doc;
      const v = parseVersion(migrated.from)!;
      const supported = parseVersion(SCHEMA_VERSION)!;
      if (v.major === supported.major && v.minor > supported.minor) {
        issues.push(makeIssue("warning", ["aive"], `project schema ${migrated.from} is newer than the supported ${SCHEMA_VERSION}; unknown fields may be rejected`, "Upgrade aive."));
      }
    } catch (err) {
      if (err instanceof AiveError) return result([makeIssue("error", ["aive"], err.message, err.hint)]);
      throw err;
    }
  }

  const validate = getCoreValidator();
  if (!validate(working)) {
    issues.push(...convertAjvErrors(validate.errors, [], projectSchema as Schema, "core"));
    return result(issues);
  }

  const project = working as Project;
  checkOutput(project, issues);
  checkIds(project, issues);
  checkClips(project, issues);
  await checkPlugins(project, plugins, opts.disabledPlugins ?? [], issues);
  return result(issues, project);
}

/** Renders issues as text for humans and Claude: one block per issue with path, problem and fix. */
export function formatIssues(issues: Issue[]): string {
  return issues
    .map((i) => {
      const src = i.source === "core" ? "" : ` [${i.source}]`;
      return `${i.severity} at ${i.path}${src}\n  problem: ${i.problem}\n  fix: ${i.fix}`;
    })
    .join("\n\n");
}

/** Error code of a project that failed validation (the CLI maps it to exit code 2). */
export const VALIDATION_FAILED = "VALIDATION_FAILED";

const count = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The validation failure error: the message lists every issue in the format of `aive validate`. */
export function validationError(errors: Issue[], warnings: Issue[]): AiveError {
  const summary = `The project has ${count(errors.length, "error")}${warnings.length > 0 ? ` and ${count(warnings.length, "warning")}` : ""}.`;
  return new AiveError(
    VALIDATION_FAILED,
    `${summary}\n\n${formatIssues([...errors, ...warnings])}`,
    "Fix the problems in project.aive.json (each one says how), then run `aive validate` again.",
    { errors, warnings },
  );
}
