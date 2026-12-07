/**
 * Schema migrations: older project files are migrated forward to {@link SCHEMA_VERSION}
 * by the core before validation (SPEC.md §3.2).
 */
import { AiveError } from "./errors.ts";
import { SCHEMA_VERSION } from "./types.ts";

/** One forward step from schema version `from` to `to`. `up` must not mutate its input. */
export interface Migration {
  from: string;
  to: string;
  /** One line describing what changes, shown to the user. */
  describe: string;
  up(doc: Record<string, unknown>): Record<string, unknown>;
}

/** All known migrations, oldest first. None exist yet (1.0 is the first version). */
export const MIGRATIONS: Migration[] = [];

/** Result of {@link migrate}. */
export interface MigrationResult {
  doc: unknown;
  from: string;
  to: string;
  /** `describe` text of every migration applied, in order. */
  applied: string[];
}

/** Parses "major.minor"; undefined when the text is not a version. */
export function parseVersion(v: unknown): { major: number; minor: number } | undefined {
  if (typeof v !== "string") return undefined;
  const m = /^(\d+)\.(\d+)$/.exec(v);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : undefined;
}

/**
 * Migrates `doc` forward to {@link SCHEMA_VERSION} by chaining `migrations`.
 * Pure: the input is never mutated. Documents already at the current version (or a
 * newer minor of the same major) are returned unchanged. Throws {@link AiveError}
 * for a missing/invalid version, a newer major version, or a version with no migration path.
 */
export function migrate(doc: unknown, migrations: Migration[] = MIGRATIONS): MigrationResult {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new AiveError("PROJECT_NOT_OBJECT", "The project file must contain a JSON object.", "Check that project.aive.json starts with `{`.");
  }
  const record = doc as Record<string, unknown>;
  const from = record["aive"];
  const fromV = parseVersion(from);
  if (fromV === undefined) {
    throw new AiveError(
      "PROJECT_VERSION_INVALID",
      from === undefined ? 'The project file has no "aive" version field.' : `The project version ${JSON.stringify(from)} is not valid.`,
      `Add \`"aive": "${SCHEMA_VERSION}"\` as the first field of project.aive.json.`,
    );
  }
  const target = parseVersion(SCHEMA_VERSION)!;
  if (fromV.major > target.major) {
    throw new AiveError(
      "PROJECT_VERSION_NEWER",
      `The project was written by a newer aive (schema ${from}, this aive supports ${SCHEMA_VERSION}).`,
      "Upgrade aive, or open the project with the aive version that created it.",
    );
  }
  if (fromV.major === target.major && fromV.minor >= target.minor) {
    return { doc, from: from as string, to: from as string, applied: [] };
  }

  let current: Record<string, unknown> = record;
  let version = from as string;
  const applied: string[] = [];
  const seen = new Set<string>();
  while (version !== SCHEMA_VERSION) {
    const step = migrations.find((m) => m.from === version);
    if (step === undefined || seen.has(version)) {
      throw new AiveError(
        "PROJECT_VERSION_UNKNOWN",
        `No migration path from project version ${version} to ${SCHEMA_VERSION}.`,
        `Set "aive" to a supported version (${SCHEMA_VERSION}) after checking the file by hand, or use an older aive to open it.`,
        { from, stuckAt: version },
      );
    }
    seen.add(version);
    current = { ...step.up(structuredClone(current)), aive: step.to };
    applied.push(step.describe);
    version = step.to;
  }
  return { doc: current, from: from as string, to: SCHEMA_VERSION, applied };
}
