import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import zlib from "node:zlib";
import { decodePng, downscale, encodePng, encodePngAsync } from "../../src/compositor/png.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { makeTempDir } from "../helpers/media.ts";

let dir: string;
before(async () => {
  dir = await makeTempDir("aive-png-");
  await mkdir(dir, { recursive: true });
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Deterministic pseudo-random RGBA test picture with an alpha channel that must be dropped. */
function picture(w: number, h: number): Buffer {
  const b = Buffer.alloc(w * h * 4);
  let s = 12345;
  for (let i = 0; i < b.length; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    b[i] = i % 4 === 3 ? 77 : (s >>> 16) & 255;
  }
  return b;
}
const rgbOf = (rgba: Buffer): Buffer => {
  const out = Buffer.alloc((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) rgba.copy(out, j, i, i + 3);
  return out;
};

test("encodePng: signature, IHDR, IDAT, IEND and chunk CRCs", () => {
  const png = encodePng(picture(7, 5), 7, 5);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunks: { type: string; data: Buffer }[] = [];
  for (let off = 8; off < png.length; ) {
    const len = png.readUInt32BE(off);
    const type = png.toString("latin1", off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    assert.equal(png.readUInt32BE(off + 8 + len), zlib.crc32(png.subarray(off + 4, off + 8 + len)), `crc of ${type}`);
    chunks.push({ type, data });
    off += 12 + len;
  }
  assert.deepEqual(chunks.map((c) => c.type), ["IHDR", "IDAT", "IEND"]);
  const ihdr = chunks[0]!.data;
  assert.equal(ihdr.readUInt32BE(0), 7);
  assert.equal(ihdr.readUInt32BE(4), 5);
  assert.deepEqual([...ihdr.subarray(8)], [8, 2, 0, 0, 0]); // 8 bit, RGB, deflate, adaptive filter, no interlace
  assert.equal(chunks[2]!.data.length, 0);
  assert.equal(zlib.inflateSync(chunks[1]!.data).length, 5 * (1 + 7 * 3));
});

test("encodePng: deterministic bytes, sync and async agree", async () => {
  const rgba = picture(64, 48);
  const a = encodePng(rgba, 64, 48);
  assert.equal(a.equals(encodePng(rgba, 64, 48)), true);
  assert.equal(a.equals(await encodePngAsync(rgba, 64, 48)), true);
});

test("encodePng: rejects a buffer of the wrong size", () => {
  assert.throws(() => encodePng(Buffer.alloc(10), 2, 2), /bytes/);
});

test("encodePng: ffmpeg decodes it to exactly the same RGB pixels", async () => {
  for (const [w, h] of [[1, 1], [16, 9], [101, 37]] as const) {
    const rgba = picture(w, h);
    const png = join(dir, `t-${w}x${h}.png`);
    const raw = join(dir, `t-${w}x${h}.rgb`);
    await writeFile(png, encodePng(rgba, w, h));
    await runFfmpeg(["-y", "-i", png, "-f", "rawvideo", "-pix_fmt", "rgb24", raw]);
    assert.equal((await readFile(raw)).equals(rgbOf(rgba)), true, `${w}x${h}`);
  }
});

test("downscale: box average, aspect ratio kept (height rounded)", () => {
  // 4x2 -> 2x1: each output pixel averages a 2x2 block
  const src = Buffer.from([
    0, 0, 0, 255, 100, 100, 100, 255, 10, 20, 30, 255, 10, 20, 30, 255,
    200, 200, 200, 255, 100, 100, 100, 255, 10, 20, 30, 255, 11, 21, 31, 255,
  ]);
  const r = downscale(src, 4, 2, 2);
  assert.equal(r.width, 2);
  assert.equal(r.height, 1);
  assert.deepEqual([...r.data], [100, 100, 100, 255, 10, 20, 30, 255]); // (0+100+200+100)/4 = 100; (20+20+20+21)/4 = 20.25 -> 20
});

test("downscale: uniform pictures stay uniform, odd ratios never read out of range", () => {
  const w = 1920;
  const h = 1080;
  const src = Buffer.alloc(w * h * 4, 0x7f);
  const r = downscale(src, w, h, 640);
  assert.equal(r.height, 360);
  assert.ok(r.data.every((v) => v === 0x7f));
  const odd = downscale(picture(101, 37), 101, 37, 33);
  assert.equal(odd.width, 33);
  assert.equal(odd.height, Math.round((37 * 33) / 101));
  assert.equal(odd.data.length, odd.width * odd.height * 4);
  assert.equal(downscale(picture(5, 100), 5, 100, 1).height, 20);
});

test("downscale: a target at least as wide as the picture returns it unchanged; result is deterministic", () => {
  const src = picture(10, 6);
  const same = downscale(src, 10, 6, 10);
  assert.equal(same.data, src);
  assert.equal(downscale(src, 10, 6, 99).width, 10);
  const a = downscale(src, 10, 6, 4);
  const b = downscale(src, 10, 6, 4);
  assert.equal(a.data.equals(b.data), true);
});

/** A PNG file from raw (already filtered) scanlines: colour type, bit depth and interlace are free so rejections can be tested. */
function rawPng(width: number, height: number, scanlines: Buffer, opts: { colorType?: number; bitDepth?: number; interlace?: number } = {}): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([opts.bitDepth ?? 8, opts.colorType ?? 6, 0, 0, opts.interlace ?? 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(scanlines)), chunk("IEND", Buffer.alloc(0))]);
}

test("decodePng: round-trips what encodePng writes (RGB in, opaque RGBA out)", () => {
  const rgba = picture(33, 17);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  const r = decodePng(encodePng(rgba, 33, 17));
  assert.deepEqual([r.width, r.height], [33, 17]);
  assert.equal(r.data.equals(rgba), true);
});

test("decodePng: all five filter types, RGB and RGBA", () => {
  const w = 5;
  const h = 5;
  const pix = picture(w, h);
  for (const [colorType, bpp] of [[2, 3], [6, 4]] as const) {
    const stride = w * bpp;
    const rows: Buffer[] = [];
    const raw = (y: number): Buffer => Buffer.from(Array.from({ length: stride }, (_, i) => pix[y * w * 4 + (Math.floor(i / bpp) * 4) + (i % bpp)]!));
    for (let y = 0; y < h; y++) {
      const cur = raw(y);
      const up = y > 0 ? raw(y - 1) : Buffer.alloc(stride);
      const out = Buffer.alloc(1 + stride);
      out[0] = y; // filter type 0..4 in turn
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp]! : 0;
        const b = up[i]!;
        const c = i >= bpp ? up[i - bpp]! : 0;
        const p = a + b - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
        const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        const pred = [0, a, b, (a + b) >> 1, paeth][y]!;
        out[1 + i] = (cur[i]! - pred) & 255;
      }
      rows.push(out);
    }
    const r = decodePng(rawPng(w, h, Buffer.concat(rows), { colorType }));
    const expected = Buffer.from(pix);
    if (colorType === 2) for (let i = 3; i < expected.length; i += 4) expected[i] = 255;
    assert.equal(r.data.equals(expected), true, `colour type ${colorType}`);
  }
});

test("decodePng: rejects other formats and damaged files with a clear error", () => {
  const good = encodePng(picture(4, 4), 4, 4);
  assert.throws(() => decodePng(Buffer.from("not a png")), /PNG/);
  assert.throws(() => decodePng(rawPng(2, 2, Buffer.alloc(2 * (1 + 2)), { colorType: 0 })), /colour type 0/);
  assert.throws(() => decodePng(rawPng(2, 2, Buffer.alloc(2 * (1 + 6)), { colorType: 2, bitDepth: 16 })), /16-bit/);
  assert.throws(() => decodePng(rawPng(2, 2, Buffer.alloc(2 * (1 + 8)), { interlace: 1 })), /Interlaced/);
  assert.throws(() => decodePng(rawPng(2, 2, Buffer.concat([Buffer.from([9]), Buffer.alloc(8), Buffer.from([0]), Buffer.alloc(8)]))), /filter/);
  assert.throws(() => decodePng(rawPng(2, 2, Buffer.alloc(5))), /data/);
  const broken = Buffer.from(good);
  broken[broken.length - 20] = broken[broken.length - 20]! ^ 0xff; // inside IDAT
  assert.throws(() => decodePng(broken), /PNG/);
  assert.throws(() => decodePng(good.subarray(0, good.length - 30)), /PNG/);
});

test("decodePng: refuses huge pictures and decompression bombs without allocating them", () => {
  // Header claims 100000x100000 (10 Gpx): rejected before anything is inflated.
  assert.throws(() => decodePng(rawPng(100000, 100000, Buffer.alloc(16))), /megapixels/);
  // A 2x2 header whose data inflates to 64 MB of zeros: stopped at the size the header allows.
  const bomb = rawPng(2, 2, Buffer.alloc(64 * 1024 * 1024));
  assert.ok(bomb.length < 200_000, `the bomb is small on disk (${bomb.length} bytes)`);
  assert.throws(() => decodePng(bomb), /larger than its 2x2 header allows/);
});
