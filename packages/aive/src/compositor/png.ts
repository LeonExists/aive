/**
 * Minimal deterministic PNG writer (8-bit RGB) and a box-filter downscaler, for `aive frames`.
 * Pure functions over RGBA buffers; the same pixels always give the same bytes (same zlib build).
 */
import zlib from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFLATE = { level: 6 } as const;

/** One PNG chunk: length, type, data, CRC-32 over type + data. */
function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Drops the alpha channel and applies PNG filter 1 (Sub) to each row, with the filter byte in front. */
function filterRows(rgba: Buffer, width: number, height: number): Buffer {
  const stride = width * 3;
  const raw = Buffer.allocUnsafe(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    let si = y * width * 4;
    let di = y * (1 + stride);
    raw[di++] = 1;
    for (let c = 0; c < 3; c++) raw[di + c] = rgba[si + c]!; // first pixel: nothing to its left
    for (let x = 1; x < width; x++) {
      si += 4;
      di += 3;
      raw[di] = rgba[si]! - rgba[si - 4]!;
      raw[di + 1] = rgba[si + 1]! - rgba[si - 3]!;
      raw[di + 2] = rgba[si + 2]! - rgba[si - 2]!;
    }
  }
  return raw;
}

/** Validates the buffer size and returns the filtered scanlines. */
function prepare(rgba: Buffer, width: number, height: number): Buffer {
  if (rgba.length !== width * height * 4) {
    throw new RangeError(`encodePng: buffer has ${rgba.length} bytes, expected ${width * height * 4} for ${width}x${height} RGBA.`);
  }
  return filterRows(rgba, width, height);
}

/** Wraps compressed scanlines into a complete PNG file. */
function assemble(idat: Buffer, width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8 bit, colour type 2 (RGB), deflate, adaptive filtering, no interlace
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

/** Encodes an RGBA buffer as an 8-bit RGB PNG (alpha is dropped), zlib level 6. Deterministic. */
export function encodePng(rgba: Buffer, width: number, height: number): Buffer {
  return assemble(zlib.deflateSync(prepare(rgba, width, height), DEFLATE), width, height);
}

/** Same bytes as {@link encodePng}, but compresses on the thread pool instead of blocking the event loop. */
export function encodePngAsync(rgba: Buffer, width: number, height: number): Promise<Buffer> {
  const raw = prepare(rgba, width, height);
  return new Promise((resolve, reject) => {
    zlib.deflate(raw, DEFLATE, (err, idat) => (err ? reject(err) : resolve(assemble(idat, width, height))));
  });
}

/**
 * Shrinks an RGBA picture to `targetW` pixels wide (height = `round(h * targetW / w)`, at least 1)
 * by averaging whole-pixel boxes with integer maths (rounded to nearest). A target at least as wide
 * as the picture returns the input unchanged.
 */
export function downscale(rgba: Buffer, width: number, height: number, targetW: number): { data: Buffer; width: number; height: number } {
  const tw = Math.max(1, Math.floor(targetW));
  if (tw >= width) return { data: rgba, width, height };
  const th = Math.max(1, Math.round((height * tw) / width));
  const out = Buffer.allocUnsafe(tw * th * 4);
  // Source box of each output column / row: [floor(i * n / t), max(start + 1, ceil((i + 1) * n / t))).
  const edges = (n: number, t: number): { lo: Int32Array; hi: Int32Array } => {
    const lo = new Int32Array(t);
    const hi = new Int32Array(t);
    for (let i = 0; i < t; i++) {
      lo[i] = Math.floor((i * n) / t);
      hi[i] = Math.min(n, Math.max(lo[i]! + 1, Math.ceil(((i + 1) * n) / t)));
    }
    return { lo, hi };
  };
  const xs = edges(width, tw);
  const ys = edges(height, th);
  let di = 0;
  for (let y = 0; y < th; y++) {
    const y0 = ys.lo[y]!;
    const y1 = ys.hi[y]!;
    for (let x = 0; x < tw; x++) {
      const x0 = xs.lo[x]!;
      const x1 = xs.hi[x]!;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let si = (sy * width + x0) * 4, end = (sy * width + x1) * 4; si < end; si += 4) {
          r += rgba[si]!;
          g += rgba[si + 1]!;
          b += rgba[si + 2]!;
          a += rgba[si + 3]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const half = n >> 1;
      out[di++] = Math.floor((r + half) / n);
      out[di++] = Math.floor((g + half) / n);
      out[di++] = Math.floor((b + half) / n);
      out[di++] = Math.floor((a + half) / n);
    }
  }
  return { data: out, width: tw, height: th };
}
