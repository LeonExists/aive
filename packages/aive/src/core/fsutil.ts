/** Small filesystem helpers shared by core modules. */
import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `fs.rename` that retries (about 5 times, 10-50 ms apart) on EPERM/EACCES/EBUSY, which Windows
 * raises while an antivirus scanner, indexer or another process briefly holds the file.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || code === undefined || !RETRY_CODES.has(code)) throw err;
      await sleep(attempt * 10);
    }
  }
}

/**
 * Writes a file atomically: temp file `.<name>.tmp-<pid>-<hex>` in the same folder (dot-prefixed so
 * watchers can ignore it), fsync, then rename over the target. The rename is retried (about 5 times,
 * 10-50 ms apart) on EPERM/EACCES/EBUSY, which Windows raises while another process holds the file.
 * The temp file is removed on failure. Parent folders are created.
 */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    const fh = await open(tmp, "w");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameWithRetry(tmp, file);
    return;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
