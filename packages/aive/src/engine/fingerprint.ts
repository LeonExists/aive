import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { AiveError } from "../core/errors.ts";

/** Bytes sampled from the start, middle and end of the file. */
const SAMPLE = 1024 * 1024;

/**
 * Quick content fingerprint for multi-GB files: sha256 over the file size and 1 MiB
 * from the start, middle and end. Returns `fp1-<size>-<first 16 hex chars>`.
 * @throws AiveError MEDIA_NOT_FOUND when the file does not exist.
 */
export async function fingerprint(file: string): Promise<string> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AiveError("MEDIA_NOT_FOUND", `Media file not found: ${file}`, "Check the path, or import the file again.", { file });
    }
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const hash = createHash("sha256").update(String(size));
    const offsets = [0, Math.max(0, Math.floor(size / 2 - SAMPLE / 2)), Math.max(0, size - SAMPLE)];
    const buf = Buffer.alloc(Math.min(SAMPLE, size));
    for (const offset of offsets) {
      if (buf.length === 0) break;
      const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
      hash.update(buf.subarray(0, bytesRead));
    }
    return `fp1-${size}-${hash.digest("hex").slice(0, 16)}`;
  } finally {
    await handle.close();
  }
}
