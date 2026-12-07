/**
 * Reading and writing `project.aive.json` (SPEC.md §3.2).
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { AiveError } from "./errors.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { findJsonError, lineColumn } from "./json-syntax.ts";
import { migrate } from "./migrate.ts";
import { PROJECT_FILE, type Project } from "./types.ts";

/** Absolute path of the project file inside `dir`. */
export function projectFilePath(dir: string): string {
  return path.join(dir, PROJECT_FILE);
}

/**
 * Reads and JSON-parses `<dir>/project.aive.json` without migrating or validating.
 * Throws PROJECT_NOT_FOUND (missing file) or PROJECT_JSON_INVALID (with line and column).
 */
export async function readProjectRaw(dir: string): Promise<unknown> {
  const file = projectFilePath(dir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AiveError("PROJECT_NOT_FOUND", `No ${PROJECT_FILE} found in ${dir}.`, "Create a project with `aive new <name>`, or run aive from inside a project folder.", { dir });
    }
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const found = findJsonError(text) ?? { offset: text.length, what: (err instanceof Error ? err.message : String(err)).split("\n")[0]! };
    const { line, column } = lineColumn(text, found.offset);
    throw new AiveError(
      "PROJECT_JSON_INVALID",
      `Invalid JSON at line ${line}, column ${column}: ${found.what}`,
      `Fix the JSON syntax at line ${line}, column ${column} of ${PROJECT_FILE}.`,
      { file, line, column },
    );
  }
}

/**
 * Reads `<dir>/project.aive.json` and migrates it to the current schema version.
 * Does not validate: run `validateProject` on {@link readProjectRaw} output for that.
 */
export async function readProject(dir: string): Promise<Project> {
  return migrate(await readProjectRaw(dir)).doc as Project;
}

/**
 * Writes the project atomically (2-space JSON plus a trailing newline) via
 * {@link writeFileAtomic}, which is safe against crashes and Windows file locks.
 * The project folder must already exist (it is never created implicitly).
 */
export async function writeProject(dir: string, project: Project): Promise<void> {
  const st = await stat(dir).catch(() => undefined);
  if (!st?.isDirectory()) {
    throw new AiveError("PROJECT_NOT_FOUND", `Project folder ${dir} does not exist.`, "Create a project with `aive new <name>`.");
  }
  await writeFileAtomic(projectFilePath(dir), `${JSON.stringify(project, null, 2)}\n`);
}
