/**
 * The index lock of one media: `<analysisDir>/index.lock` holds the pid of the process that is indexing it, when it
 * started and how far it is ("transcript", 0.4). A second `vision index` or import hook reads it instead of starting a
 * second whisper run, and `vision status` shows it. A lock whose process is gone is stale and is taken over.
 *
 * Only `node:` built-ins are used (plugin boundary).
 */
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

/** Name of the lock file inside a media's analysis folder. */
export const LOCK_FILE = "index.lock";
/** A lock file that cannot be read is given this long (ms) to be completely written before it counts as stale. */
const UNREADABLE_GRACE_MS = 60_000;
/** Progress is written to the lock at most this often (ms). */
const WRITE_EVERY_MS = 500;

/** What the lock file holds. */
export interface LockInfo {
  pid: number;
  /** ISO time the indexing started. */
  startedAt: string;
  /** What it is doing: "pictures", "transcript", "sheets". */
  stage: string;
  /** 0..1 within the stage. */
  progress: number;
}

/** True when a process with this id exists (it may belong to another user: that still counts as alive). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

/** "transcript 40%" */
export function lockText(info: Pick<LockInfo, "stage" | "progress">): string {
  return `${info.stage} ${Math.round(info.progress * 100)}%`;
}

/** The lock of the analysis folder `dir` when a live process holds it; null when there is none or it is stale (a stale file is removed). */
export async function readLock(dir: string): Promise<LockInfo | null> {
  const file = path.join(dir, LOCK_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return null;
  }
  try {
    const info = JSON.parse(text) as Partial<LockInfo>;
    if (typeof info.pid === "number" && Number.isInteger(info.pid)) {
      if (pidAlive(info.pid)) return { pid: info.pid, startedAt: String(info.startedAt ?? ""), stage: String(info.stage ?? "starting"), progress: typeof info.progress === "number" ? info.progress : 0 };
      await rm(file, { force: true });
      return null;
    }
  } catch {
    // unreadable: being written right now, or damaged
  }
  const age = await stat(file).then((s) => Date.now() - s.mtimeMs, () => Infinity);
  if (age > UNREADABLE_GRACE_MS) {
    await rm(file, { force: true });
    return null;
  }
  return { pid: 0, startedAt: "", stage: "starting", progress: 0 };
}

/** A lock held by this process. */
export interface HeldLock {
  /** Records what the indexing is doing (written to the file at most twice a second, at once when the stage changes). */
  set(stage: string, progress: number): void;
  /** Removes the lock file. */
  release(): Promise<void>;
}

/** Takes the lock of `dir`: the held lock, or the live holder's {@link LockInfo} when someone else has it. */
export async function acquireLock(dir: string): Promise<{ held: HeldLock } | { busy: LockInfo }> {
  const file = path.join(dir, LOCK_FILE);
  await mkdir(dir, { recursive: true });
  const info: LockInfo = { pid: process.pid, startedAt: new Date().toISOString(), stage: "starting", progress: 0 };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const handle = await open(file, "wx");
      try {
        await handle.writeFile(JSON.stringify(info));
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const other = await readLock(dir);
      if (other !== null) return { busy: other };
    }
    if (attempt === 4) return { busy: { pid: 0, startedAt: "", stage: "starting", progress: 0 } };
  }
  let lastWrite = 0;
  let writing: Promise<void> = Promise.resolve();
  let released = false;
  return {
    held: {
      set(stage, progress) {
        const changed = stage !== info.stage;
        info.stage = stage;
        info.progress = Math.max(0, Math.min(1, progress));
        const now = Date.now();
        if (released || (!changed && now - lastWrite < WRITE_EVERY_MS)) return;
        lastWrite = now;
        // Temp file + rename, so a reader (another process's `vision status`) never sees half-written JSON.
        const tmp = `${file}.${process.pid}.tmp`;
        writing = writing.then(() =>
          released ? undefined : writeFile(tmp, JSON.stringify(info)).then(() => rename(tmp, file)).catch(() => rm(tmp, { force: true }).catch(() => undefined)),
        );
      },
      async release() {
        released = true;
        await writing;
        await rm(file, { force: true });
      },
    },
  };
}
