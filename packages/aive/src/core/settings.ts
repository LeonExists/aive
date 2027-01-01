/**
 * Settings system for aive. See SPEC.md §11.
 * File format: nested JSON. Keys are dotted paths. Precedence: project > global > default.
 * Files are read synchronously (small files, keeps the API simple).
 */
import path from "node:path";
import fs from "node:fs";
import { AiveError } from "./errors.ts";
import { globalPaths, projectPaths } from "./paths.ts";
import { didYouMean } from "./suggest.ts";

/** The TypeScript type of a setting value. */
export type SettingType = "string" | "number" | "boolean" | "string[]";

/**
 * Metadata for one setting.
 * `integer` requires a whole number; `enum` restricts string values; `pattern` is a regular expression for string
 * values; `min`/`max` bound numbers.
 */
export interface SettingDef {
  key: string; type: SettingType; default: unknown; explain: string;
  enum?: readonly string[]; min?: number; max?: number; integer?: boolean;
  /** Regular expression (source text) the WHOLE string value must match: it is anchored as `^(?:pattern)$`. */
  pattern?: string;
}

/** Where the resolved value came from. */
export type SettingSource = "default" | "global" | "project";

/** A setting value together with its provenance. */
export interface ResolvedSetting { key: string; value: unknown; source: SettingSource; def: SettingDef }

/** Read-only view of the merged settings. */
export interface Settings {
  /** Resolved value; throws `SETTING_UNKNOWN` for unknown keys. */
  get(key: string): unknown;
  /** Value + provenance; throws `SETTING_UNKNOWN` for unknown keys. */
  resolve(key: string): ResolvedSetting;
  /** All settings resolved (one per def). */
  all(): ResolvedSetting[];
  /** Dotted keys in settings files that do not match any registered def. */
  unknownKeys(): string[];
}

/** Built-in settings shipped with aive core. All explanations are written for a non-expert user. */
export const CORE_SETTINGS: readonly SettingDef[] = [
  { key: "preview.enabled", type: "boolean", default: true,
    explain: "Create small, fast copies of your videos (proxies) for smooth previewing; also enables `aive preview`." },
  { key: "preview.proxyHeight", type: "number", default: 540, min: 144, max: 2160, integer: true,
    explain: "Height in pixels of preview proxies; lower values are faster on slow machines." },
  { key: "preview.port", type: "number", default: 4321, min: 0, max: 65535, integer: true,
    explain: "Port `aive preview` listens on; 0 = pick a free port automatically." },
  { key: "render.encoder", type: "string", default: "auto",
    enum: ["auto", "nvenc", "videotoolbox", "qsv", "cpu"],
    explain: "Which part of your computer encodes video: auto = let aive pick; nvenc = NVIDIA GPU; videotoolbox = Mac GPU; qsv = Intel GPU; cpu = slowest but works everywhere." },
  { key: "render.codec", type: "string", default: "h264", enum: ["h264", "h265"],
    explain: "h264 plays everywhere; h265 makes smaller files but some players and sites can't open it." },
  { key: "render.quality", type: "string", default: "high", enum: ["high", "medium", "draft"],
    explain: "high = best looking, slower, bigger files; draft = quick low-quality test render." },
  { key: "render.threads", type: "number", default: 0, min: 0, integer: true,
    explain: "How many processor cores a render may use; 0 = automatic." },
  { key: "render.segmentSeconds", type: "number", default: 30, min: 2, max: 600, integer: true,
    explain: "Long renders are split into segments of this length so they can resume after a failure." },
  { key: "frames.width", type: "number", default: 960, min: 0, integer: true,
    explain: "Width of images made by `aive frames`; height adjusts automatically; 0 = full output size." },
  { key: "vision.baseFps", type: "number", default: 0.1, min: 0.01, max: 2,
    explain: "How many frames per second the index samples besides scene changes (0.1 = one every 10 s); higher finds more detail but takes longer." },
  { key: "vision.zoomFps", type: "number", default: 4, min: 1, max: 10,
    explain: "How many frames per second a close look (`aive vision zoom`) samples inside the range Claude asks about." },
  { key: "vision.cellWidth", type: "number", default: 320, min: 96, max: 960, integer: true,
    explain: "Width of each picture on a contact sheet (the overview image Claude looks at); wider is sharper but costs more." },
  { key: "vision.grid", type: "string", default: "4x4", pattern: "^[1-8]x[1-8]$",
    explain: "Columns x rows of pictures on one contact sheet, e.g. 4x4 = 16 pictures; written as 4x4, 3x2 and so on (1 to 8 each)." },
  { key: "vision.tokenBudget", type: "number", default: 20000, min: 1000, max: 200000, integer: true,
    explain: "Rough limit of image tokens one look may cost Claude; aive splits bigger looks into several steps." },
  { key: "vision.sceneThreshold", type: "number", default: 10, min: 1, max: 100,
    explain: "How big a picture change counts as a new shot (lower finds more shots, higher finds only obvious cuts)." },
  { key: "transcript.enabled", type: "boolean", default: true,
    explain: "Transcribe speech (with a word-by-word timeline) when you import a video; turn off to skip it." },
  { key: "transcript.model", type: "string", default: "base",
    enum: ["tiny", "tiny.en", "base", "base.en", "small", "small.en", "medium", "medium.en", "large-v3-turbo"],
    explain: "Which speech-recognition model to use: tiny and base are fastest but make more mistakes; small and medium are more accurate and slower; large-v3-turbo is the most accurate. Names ending in .en understand English only and are a bit faster." },
  { key: "transcript.language", type: "string", default: "auto",
    explain: "Spoken language: auto lets the model detect it, or give a language code like en, de, fr, es." },
  { key: "transcript.gpu", type: "boolean", default: false,
    explain: "Use the graphics chip for speech recognition (Mac: Metal). About 3–4 times as fast with the same words; the Mac then keeps a shader cache in its own system cache folder, outside aive's folder. Off keeps everything inside aive." },
  { key: "transcript.chunkSeconds", type: "number", default: 600, min: 60, max: 3600, integer: true,
    explain: "Long recordings are transcribed in pieces of this length so an interruption loses little work." },
  { key: "workflow.roughCutFirst", type: "boolean", default: true,
    explain: "Claude makes a rough cut first and stops for your review before adding zooms, visuals and music." },
  { key: "plugins.enabled", type: "string[]",
    default: ["cut","zoom-pan","media-elements","custom-visuals","vision-transcript",
              "labeling-library","audio","captions","style-creator","review",
              "silence-filler","export-presets"],
    explain: "Names of the plugins that are switched on." },
];

/** Constraint-violation message, or undefined. Used by coercion and file loading. */
function constraintMsg(def: SettingDef, value: unknown): string | undefined {
  if (def.enum !== undefined && !def.enum.includes(value as string))
    return `"${value}" is not allowed; allowed values: ${def.enum.join(", ")}`;
  if (def.pattern !== undefined && typeof value === "string" && !new RegExp(`^(?:${def.pattern})$`).test(value))
    return `"${value}" is not in the expected form (pattern ${def.pattern})`;
  if (typeof value === "number") {
    if (def.integer && !Number.isInteger(value)) return `${value} must be a whole number`;
    if (def.min !== undefined && value < def.min) return `${value} is below minimum ${def.min}`;
    if (def.max !== undefined && value > def.max) return `${value} is above maximum ${def.max}`;
  }
  return undefined;
}

function matchesType(type: SettingType, value: unknown): boolean {
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number";
  if (type === "string") return typeof value === "string";
  return Array.isArray(value) && (value as unknown[]).every((x) => typeof x === "string");
}

/** Flatten nested object to dotted-key map; throws `{ dotKey }` on any key containing a dot. */
function flattenObj(obj: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k.includes(".")) throw Object.assign(new Error("dotkey"), { dotKey: prefix ? `${prefix}.${k}` : k });
    const dk = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v))
      Object.assign(out, flattenObj(v as Record<string, unknown>, dk));
    else out[dk] = v;
  }
  return out;
}

/** Set a dotted key inside a nested object, creating missing intermediates. Throws if an intermediate is not a plain object. */
function deepSet(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]!;
    const existing = cur[p];
    if (existing === undefined) {
      cur[p] = {};
    } else if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
      throw new AiveError("SETTINGS_FILE_INVALID",
        `Cannot set "${key}": "${parts.slice(0, i + 1).join(".")}" is not an object in the settings file.`,
        "Fix or delete the settings file.");
    }
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

/** Remove a dotted key from a nested object; prune empty parent objects outward. */
function deepUnset(obj: Record<string, unknown>, key: string): void {
  const parts = key.split(".");
  const refs: Record<string, unknown>[] = [obj];
  for (let i = 0; i < parts.length - 1; i++) {
    const next = refs[i]![parts[i]!];
    if (next === null || typeof next !== "object" || Array.isArray(next)) return;
    refs.push(next as Record<string, unknown>);
  }
  delete refs[refs.length - 1]![parts[parts.length - 1]!];
  for (let i = refs.length - 1; i >= 1; i--) {
    if (Object.keys(refs[i]!).length === 0) delete refs[i - 1]![parts[i - 1]!];
    else break;
  }
}

/** Parse a JSON file and assert it is a plain object. Returns `{}` on ENOENT. */
function parseJsonObj(filePath: string): Record<string, unknown> {
  let raw: string;
  try { raw = fs.readFileSync(filePath, "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch {
    throw new AiveError("SETTINGS_FILE_INVALID", `Malformed JSON in "${filePath}".`, "Fix or delete the file.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new AiveError("SETTINGS_FILE_INVALID",
      `"${filePath}" must be a JSON object (not an array or primitive).`, "Fix or delete the file.");
  return parsed as Record<string, unknown>;
}

/** Read and validate a settings file. Collects unknown keys; throws `SETTINGS_FILE_INVALID` on bad type/constraint. */
function readSettingsFile(filePath: string, defMap: Map<string, SettingDef>): { known: Record<string, unknown>; unk: Record<string, unknown> } {
  const parsed = parseJsonObj(filePath);
  let flat: Record<string, unknown>;
  try { flat = flattenObj(parsed); }
  catch (e) {
    const dk = (e as { dotKey?: string }).dotKey ?? "?";
    throw new AiveError("SETTINGS_FILE_INVALID",
      `"${filePath}" contains a flat dotted key "${dk}"; use nested objects, not flat dotted keys.`,
      `Replace { "${dk}": … } with { … } nested structure.`);
  }
  const known: Record<string, unknown> = {};
  const unk: Record<string, unknown> = {};
  for (const [dk, v] of Object.entries(flat)) {
    const def = defMap.get(dk);
    if (!def) { unk[dk] = v; continue; }
    if (!matchesType(def.type, v))
      throw new AiveError("SETTINGS_FILE_INVALID",
        `"${dk}" in "${filePath}" has wrong type (expected ${def.type}).`, "Fix or remove the key.");
    const msg = constraintMsg(def, v);
    if (msg) throw new AiveError("SETTINGS_FILE_INVALID",
      `"${dk}" in "${filePath}": ${msg}.`, "Fix or remove the key.");
    known[dk] = v;
  }
  return { known, unk };
}

/** Atomic write: write then rename. Temp write is inside the try so ENOSPC cleans up. Waits between retries for Windows. */
function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath),
    `.settings.json.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  for (let i = 0; i < 5; i++) {
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, filePath);
      return;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (i < 4 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
        continue;
      }
      throw e;
    }
  }
}

const KEY_RE = /^[A-Za-z][\w-]*(\.[A-Za-z][\w-]*)*$/;

function mergedDefs(extraDefs: readonly SettingDef[]): readonly SettingDef[] {
  if (!extraDefs.length) return CORE_SETTINGS;
  const seen = new Set<string>(CORE_SETTINGS.map((d) => d.key));
  for (const def of extraDefs) {
    if (!KEY_RE.test(def.key)) throw new AiveError("SETTING_INVALID",
      `Key "${def.key}" has an invalid shape.`,
      "Keys must match ^[A-Za-z][\\w-]*(\\.[A-Za-z][\\w-]*)* (e.g. myplugin.myKey).");
    if (seen.has(def.key)) throw new AiveError("SETTING_DUPLICATE",
      `Duplicate setting key "${def.key}".`, "Plugin setting keys must not duplicate any existing key.");
    for (const k of seen) {
      if (k.startsWith(`${def.key}.`) || def.key.startsWith(`${k}.`))
        throw new AiveError("SETTING_DUPLICATE",
          `Key "${def.key}" is a dotted prefix of (or prefixed by) existing key "${k}".`,
          "Setting keys must not be dotted prefixes of each other.");
    }
    seen.add(def.key);
    if (!["string", "number", "boolean", "string[]"].includes(def.type)) throw new AiveError("SETTING_INVALID",
      `Setting "${def.key}" has unknown type "${String(def.type)}".`,
      "Use one of: string, number, boolean, string[].");
    if (!matchesType(def.type, def.default)) throw new AiveError("SETTING_INVALID",
      `Default for "${def.key}" has wrong type (expected ${def.type}).`,
      "Fix the default in your plugin setting definition.");
    if (def.type === "number" && typeof def.default === "number" && !Number.isFinite(def.default))
      throw new AiveError("SETTING_INVALID",
        `Default for "${def.key}" is not a finite number.`,
        "Use a finite number as the default.");
    if (def.pattern !== undefined) {
      if (def.type !== "string") throw new AiveError("SETTING_INVALID",
        `Setting "${def.key}" has a pattern but is of type ${def.type}.`, "Patterns only apply to string settings; remove the pattern.");
      try { new RegExp(`^(?:${def.pattern})$`); }
      catch (e) {
        throw new AiveError("SETTING_INVALID",
          `The pattern of "${def.key}" is not a valid regular expression: ${(e as Error).message}`, "Fix the pattern in your plugin setting definition.");
      }
    }
    const msg = constraintMsg(def, def.default);
    if (msg) throw new AiveError("SETTING_INVALID",
      `Default for "${def.key}": ${msg}.`, "Fix the default in your plugin setting definition.");
  }
  return [...CORE_SETTINGS, ...extraDefs];
}

/**
 * Validates plugin setting definitions (key shape, duplicates and prefix clashes with core keys
 * and each other, type, default against enum/min/max). Throws `AiveError` on the first problem.
 */
export function checkSettingDefs(defs: readonly SettingDef[]): void {
  mergedDefs(defs);
}

function requireDef(key: string, defMap: Map<string, SettingDef>): SettingDef {
  const def = defMap.get(key);
  if (!def) throw new AiveError("SETTING_UNKNOWN",
    `Unknown setting "${key}".${didYouMean(key, defMap.keys())}`,
    "`aive settings list` shows all settings.");
  return def;
}

/** Resolve the settings file path for the given scope; throws when project scope lacks a dir. */
function resolveFile(scope: "global" | "project", projectDir: string | undefined): string {
  if (scope === "project") {
    if (!projectDir) throw new AiveError("SETTING_INVALID",
      "Cannot set/unset a project setting without a project directory.",
      "Run inside a project folder or pass projectDir.");
    return projectPaths(projectDir).settings;
  }
  return globalPaths().settings;
}

/** Return a shallow copy of arrays to prevent mutation of stored/default values. */
function safeCopy(v: unknown): unknown { return Array.isArray(v) ? [...v as unknown[]] : v; }

/**
 * Coerce a raw value (usually from the CLI) to the typed value expected by `def`.
 * Validates enum membership, integer constraint, and min/max.
 */
export function coerceSetting(def: SettingDef, raw: unknown): unknown {
  let v: unknown;
  if (def.type === "boolean") {
    if (typeof raw === "boolean") { v = raw; }
    else if (typeof raw === "string") {
      const lo = raw.toLowerCase();
      if (lo === "true" || lo === "yes" || lo === "on" || lo === "1") v = true;
      else if (lo === "false" || lo === "no" || lo === "off" || lo === "0") v = false;
      else throw new AiveError("SETTING_INVALID",
        `"${raw}" is not a valid boolean for "${def.key}".`,
        "Use true, false, yes, no, on, off, 1 or 0.");
    } else throw new AiveError("SETTING_INVALID",
      `Invalid boolean for "${def.key}".`, "Use true, false, yes, no, on, off, 1 or 0.");
  } else if (def.type === "number") {
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) throw new AiveError("SETTING_INVALID",
        `${raw} is not a finite number for "${def.key}".`, "Provide a finite numeric value.");
      v = raw;
    } else if (typeof raw === "string") {
      if (raw.trim() === "") throw new AiveError("SETTING_INVALID",
        `Empty string is not valid for number setting "${def.key}".`, "Provide a numeric value.");
      if (!/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw.trim())) throw new AiveError("SETTING_INVALID",
        `"${raw}" is not a valid decimal number for "${def.key}".`,
        "Use decimal notation (e.g. 42 or 3.14); hex, binary and underscored literals are not accepted.");
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new AiveError("SETTING_INVALID",
        `"${raw}" is not a finite number for "${def.key}".`, "Provide a finite numeric value.");
      v = n;
    } else throw new AiveError("SETTING_INVALID",
      `Invalid number for "${def.key}".`, "Provide a numeric value.");
  } else if (def.type === "string") {
    if (typeof raw !== "string") throw new AiveError("SETTING_INVALID",
      `Invalid string for "${def.key}".`, "Provide a string value.");
    v = raw;
  } else {
    // string[]
    if (Array.isArray(raw)) {
      for (const item of raw as unknown[])
        if (typeof item !== "string") throw new AiveError("SETTING_INVALID",
          `Non-string item in array for "${def.key}".`, "All items must be strings.");
      v = (raw as string[]).filter((s) => s.length > 0);
    } else if (typeof raw === "string") {
      const t = raw.trim();
      if (t.startsWith("[")) {
        let p: unknown;
        try { p = JSON.parse(t); }
        catch { throw new AiveError("SETTING_INVALID", `Invalid JSON array for "${def.key}".`,
          "Provide a JSON array or comma-separated list."); }
        if (!Array.isArray(p)) throw new AiveError("SETTING_INVALID",
          `Expected a JSON array for "${def.key}".`, "Provide a JSON array.");
        for (const item of p as unknown[])
          if (typeof item !== "string") throw new AiveError("SETTING_INVALID",
            `Non-string item in JSON array for "${def.key}".`, "All items must be strings.");
        v = (p as string[]).filter((s) => s.length > 0);
      } else {
        v = t.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
      }
    } else throw new AiveError("SETTING_INVALID",
      `Invalid string[] for "${def.key}".`, "Provide a JSON array or comma-separated list.");
  }
  const msg = constraintMsg(def, v);
  if (msg) throw new AiveError("SETTING_INVALID", `"${def.key}": ${msg}.`, "Check allowed values/range.");
  return v;
}

/**
 * Load and merge global and optional project settings.
 * Global file: `globalPaths().settings`. Project file: `projectPaths(projectDir).settings`.
 */
export function loadSettings(opts?: { projectDir?: string; extraDefs?: readonly SettingDef[] }): Settings {
  const { projectDir, extraDefs = [] } = opts ?? {};
  const allDefs = mergedDefs(extraDefs);
  const defMap = new Map<string, SettingDef>(allDefs.map((d) => [d.key, d]));
  const gData = readSettingsFile(globalPaths().settings, defMap);
  const pData = projectDir
    ? readSettingsFile(projectPaths(projectDir).settings, defMap)
    : { known: {} as Record<string, unknown>, unk: {} as Record<string, unknown> };
  const unkSet = new Set<string>([...Object.keys(gData.unk), ...Object.keys(pData.unk)]);
  function getR(key: string): ResolvedSetting {
    const def = requireDef(key, defMap);
    if (Object.prototype.hasOwnProperty.call(pData.known, key))
      return { key, value: safeCopy(pData.known[key]), source: "project", def };
    if (Object.prototype.hasOwnProperty.call(gData.known, key))
      return { key, value: safeCopy(gData.known[key]), source: "global", def };
    return { key, value: safeCopy(def.default), source: "default", def };
  }
  return {
    get: (key) => getR(key).value,
    resolve: (key) => getR(key),
    all: () => allDefs.map((d) => getR(d.key)),
    unknownKeys: () => [...unkSet],
  };
}

/**
 * Write a setting. Creates files/dirs as needed; uses atomic rename.
 * Does NOT call `loadSettings`, so it works even when other file values are invalid.
 */
export function setSetting(key: string, raw: unknown,
  opts: { scope: "global" | "project"; projectDir?: string; extraDefs?: readonly SettingDef[] }
): ResolvedSetting {
  const { scope, projectDir, extraDefs = [] } = opts;
  const defMap = new Map<string, SettingDef>(mergedDefs(extraDefs).map((d) => [d.key, d]));
  const def = requireDef(key, defMap);
  const value = coerceSetting(def, raw);
  const filePath = resolveFile(scope, projectDir);
  const data = parseJsonObj(filePath);
  deepSet(data, key, value);
  writeJsonAtomic(filePath, data);
  return { key, value, source: scope, def };
}

/**
 * Remove a setting from the specified scope's file. Prunes empty parent objects.
 * Does NOT call `loadSettings`, so it works even when other file values are invalid.
 */
export function unsetSetting(key: string,
  opts: { scope: "global" | "project"; projectDir?: string; extraDefs?: readonly SettingDef[] }
): void {
  const { scope, projectDir, extraDefs = [] } = opts;
  const defMap = new Map<string, SettingDef>(mergedDefs(extraDefs).map((d) => [d.key, d]));
  requireDef(key, defMap);
  const filePath = resolveFile(scope, projectDir);
  if (!fs.existsSync(filePath)) return;
  const data = parseJsonObj(filePath);
  deepUnset(data, key);
  writeJsonAtomic(filePath, data);
}

/**
 * Return the full explanation for a setting and its current resolved value.
 * Useful for `aive settings explain <key>`.
 */
export function explainSetting(key: string,
  opts?: { projectDir?: string; extraDefs?: readonly SettingDef[] }
): { key: string; explain: string; type: SettingType; default: unknown; allowed?: readonly string[]; min?: number; max?: number; value: unknown; source: SettingSource } {
  const defMap = new Map<string, SettingDef>(mergedDefs(opts?.extraDefs ?? []).map((d) => [d.key, d]));
  const def = requireDef(key, defMap);
  const resolved = loadSettings(opts).resolve(key);
  return { key, explain: def.explain, type: def.type, default: def.default,
           allowed: def.enum, min: def.min, max: def.max, value: resolved.value, source: resolved.source };
}
