/**
 * `aive new`: creates a project folder with the layout of SPEC.md §3.8 and the
 * `aive/*.md` templates of §7, then saves version 1.
 */
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { AiveError } from "./errors.ts";
import { SCHEMA_VERSION, type Project } from "./types.ts";
import { saveVersion } from "./versions.ts";
import { writeFileAtomic } from "./fsutil.ts";
import { projectPaths } from "./paths.ts";

/** Options for {@link newProject}. */
export interface NewProjectOpts {
  width?: number;
  height?: number;
  fps?: number;
  now?: () => Date;
}

/** Unicode letters and digits plus `._ -`; this excludes `<>:"/\\|?*` and control characters. */
const SAFE_NAME = /^[\p{L}\p{N}._ -]+$/u;
const MAX_NAME_LENGTH = 100;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

const TEMPLATES: Record<string, string> = {
  "style.md": `# Project style

Project style. List only values that differ from your global style.
`,
  "aive/brief.md": `# Brief

- Purpose: what is this video for?
- Audience: who watches it?
- Goal: what should the viewer think, feel or do afterwards?
- Target length: e.g. 3 minutes
- Must-haves: scenes, quotes or facts that have to be in
`,
  "aive/rules.md": `# Rules

Hard rules Claude never breaks in this project. One per line.

- Example: never cut the disclaimer.
`,
  "aive/workflow.md": `# Workflow

Steps Claude follows, and where it stops to check with you.

1. Read brief.md, rules.md, style.md and memory.md.
2. Look at the footage (\`aive frames --media\`): sample sparsely and ask the user about content (vision index arrives in Phase 2).
3. Make a rough cut.
4. **Stop and ask for your check.** Do not continue until you have approved the rough cut.
5. Add zooms, visuals, music and captions.
6. Verify frames (render stills at key points and look at them).
7. Export.
`,
  "aive/brand.md": `# Brand

- Logos: files and where they go
- Intro / outro: files and when to use them
- Watermark: file, corner, opacity
- Legal text: wording that must appear, and where
`,
  "aive/memory.md": `# Memory

What Claude has learned from your feedback on this project. Claude adds a line here whenever you correct it.
`,
  "aive/changelog.md": `# Changelog

Every edit: version, what changed, why.
`,
  // Undo history lives in .aive/versions and is not regenerable, so it stays tracked.
  ".gitignore": `.aive/*
!.aive/versions/
renders/
`,
};

/** Validates a project folder name; throws NAME_INVALID. */
function checkName(name: string): void {
  const bad = name.length > MAX_NAME_LENGTH || !SAFE_NAME.test(name) || name === "." || name === ".." || /^\s|[\s.]$/.test(name) || WINDOWS_RESERVED.test(name);
  if (bad) {
    throw new AiveError("NAME_INVALID", `"${name}" is not a safe project folder name.`, "Use letters, digits, '-', '_', '.' and spaces only (max 100 characters); no slashes, and no leading/trailing space or trailing dot.", { name });
  }
}

/** Validates output settings; throws OUTPUT_INVALID. */
function checkOutput(width: number, height: number, fps: number): void {
  const dim = (v: number): boolean => Number.isInteger(v) && v >= 16 && v % 2 === 0;
  if (!dim(width) || !dim(height)) {
    throw new AiveError("OUTPUT_INVALID", `Invalid size ${width}x${height}.`, "Width and height must be even whole numbers of at least 16.", { width, height });
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
    throw new AiveError("OUTPUT_INVALID", `Invalid frame rate ${fps}.`, "fps must be greater than 0 and at most 240.", { fps });
  }
}

/**
 * Creates `<parentDir>/<name>/` with the default project layout and version 1. Returns the project dir.
 * If anything fails midway, what was created is removed again.
 */
export async function newProject(parentDir: string, name: string, opts: NewProjectOpts = {}): Promise<string> {
  checkName(name);
  const width = opts.width ?? 1920;
  const height = opts.height ?? 1080;
  const fps = opts.fps ?? 30;
  checkOutput(width, height, fps);

  const dir = join(parentDir, name);
  const info = await stat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const existed = info !== null;
  if (info && (!info.isDirectory() || (await readdir(dir)).length > 0)) {
    throw new AiveError("PROJECT_EXISTS", `${dir} already exists${info.isDirectory() ? " and is not empty" : " and is a file"}.`, "Pick another name, or open the existing project.", { dir });
  }

  const project: Pick<Project, "aive" | "output" | "media" | "tracks"> = {
    aive: SCHEMA_VERSION,
    output: { width, height, fps },
    media: {},
    tracks: [
      { id: "v1", kind: "video", clips: [] },
    ],
  };
  try {
    const p = projectPaths(dir);
    for (const sub of [p.mdDir, p.media, p.renders, p.versions]) await mkdir(sub, { recursive: true });
    for (const [file, text] of Object.entries(TEMPLATES)) await writeFileAtomic(join(dir, file), text);
    await writeFileAtomic(p.file, `${JSON.stringify(project, null, 2)}\n`);
    await saveVersion(dir, { message: "New project", source: "new" }, opts.now ? { now: opts.now } : undefined);
  } catch (err) {
    // Remove only what we made: the whole folder, or (if it pre-existed empty) its contents.
    if (existed) for (const entry of await readdir(dir).catch(() => [])) await rm(join(dir, entry), { recursive: true, force: true });
    else await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return dir;
}
