/** Helpers for the Phase 2 acceptance test: splitting a printed command line, and classifying frames by their scene colours. */
import { decodeSourceFrame, ffmpegBytes } from "./phase1-helpers.ts";

/** Splits a printed command line like `aive cut delete 0:35-1:05 --why "remove phone"` into arguments (double quotes group words). */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] ?? m[2] ?? "");
  return out;
}

/** The mean colour of the region of an RGB buffer (`channels` 3 = rgb24, 4 = rgba): the lower 70 % and the middle 90 % of the picture. */
export function regionMean(px: Uint8Array | Buffer, width: number, height: number, channels: 3 | 4): [number, number, number] {
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = Math.floor(height * 0.3); y < height; y++) {
    for (let x = Math.floor(width * 0.05); x < Math.floor(width * 0.95); x++) {
      for (let k = 0; k < 3; k++) sum[k]! += px[(y * width + x) * channels + k]!;
      n++;
    }
  }
  return [sum[0]! / n, sum[1]! / n, sum[2]! / n];
}

/** Euclidean distance of two colours. */
export const colourDistance = (a: number[], b: number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

/** The reference colour of each scene (index 0 = scene 1), measured from the middle of the scene in the source file. */
export async function sceneColours(file: string, scenes: { t0: number; t1: number }[], fps: number): Promise<[number, number, number][]> {
  const W = 160;
  const H = 90;
  const out: [number, number, number][] = [];
  for (const s of scenes) out.push(regionMean(await decodeSourceFrame(file, (s.t0 + s.t1) / 2, W, H, fps), W, H, 3));
  return out;
}

/** The 1-based scene number whose reference colour is nearest to `colour`, with the distances to all scenes. */
export function nearestScene(colour: number[], refs: number[][]): { scene: number; distances: number[] } {
  const distances = refs.map((r) => colourDistance(colour, r));
  return { scene: distances.indexOf(Math.min(...distances)) + 1, distances };
}

/** Decodes a video at `fps` frames per second, scaled to 160 x 90, and returns the mean colour of each sampled frame (frame k is at k / fps s). */
export async function sampleColours(file: string, fps: number): Promise<[number, number, number][]> {
  const W = 160;
  const H = 90;
  const buf = await ffmpegBytes(["-i", file, "-an", "-vf", `fps=${fps},scale=${W}:${H}:flags=bicubic`, "-pix_fmt", "rgb24", "-f", "rawvideo"]);
  const size = W * H * 3;
  const out: [number, number, number][] = [];
  for (let off = 0; off + size <= buf.length; off += size) out.push(regionMean(buf.subarray(off, off + size), W, H, 3));
  return out;
}
