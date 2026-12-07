import assert from "node:assert/strict";
import { test } from "node:test";
import { isAiveError } from "../../src/core/errors.ts";
import { composite, div255, parseHexColor } from "../../src/compositor/composite.ts";

type Rgba = [number, number, number, number];

/** A w x h RGBA buffer, every pixel `px`. */
function solid(w: number, h: number, px: Rgba): Buffer {
  const b = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) b.set(px, i * 4);
  return b;
}
/** Pixel (x, y) of a buffer that is `w` wide. */
const pixel = (b: Buffer, w: number, x: number, y: number): number[] => [...b.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
const out3 = { width: 3, height: 3, background: [10, 20, 30] as [number, number, number] };

test("div255: exact rounded division for the whole range", () => {
  for (let x = 0; x <= 255 * 255; x++) assert.equal(div255(x), Math.round(x / 255), `x=${x}`);
});

test("parseHexColor: #RRGGBB", () => {
  assert.deepEqual(parseHexColor("#000000"), [0, 0, 0]);
  assert.deepEqual(parseHexColor("#FF8000"), [255, 128, 0]);
  assert.deepEqual(parseHexColor("#0a0B0c"), [10, 11, 12]);
  for (const bad of ["red", "#12345", "#GGGGGG", "123456", ""]) {
    assert.throws(() => parseHexColor(bad), (e) => isAiveError(e) && e.code === "COLOR_INVALID");
  }
});

test("composite: no layers gives the opaque background", () => {
  const r = composite([], out3);
  assert.equal(r.length, 36);
  for (let i = 0; i < 9; i++) assert.deepEqual([...r.subarray(i * 4, i * 4 + 4)], [10, 20, 30, 255]);
});

test("composite: a single full-frame opaque layer is returned as is (no copy)", () => {
  const data = solid(3, 3, [1, 2, 3, 255]);
  const layer = { data, width: 3, height: 3, x: 0, y: 0, opacity: 1, opaque: true };
  assert.equal(composite([layer], out3), data);
  // without the flag the alpha channel is checked
  assert.equal(composite([{ ...layer, opaque: undefined }], out3), data);
});

test("composite: the fast path is not taken for a translucent buffer or opacity < 1", () => {
  const data = solid(3, 3, [200, 100, 0, 255]);
  const half = composite([{ data, width: 3, height: 3, x: 0, y: 0, opacity: 0.5 }], out3);
  assert.notEqual(half, data);
  const holey = Buffer.from(data);
  holey[3] = 0; // first pixel fully transparent
  const r = composite([{ data: holey, width: 3, height: 3, x: 0, y: 0, opacity: 1 }], out3);
  assert.notEqual(r, holey);
  assert.deepEqual(pixel(r, 3, 0, 0), [10, 20, 30, 255]); // background shows through
  assert.deepEqual(pixel(r, 3, 1, 0), [200, 100, 0, 255]);
});

test("composite: 50 % opacity blends with exact rounded integer maths", () => {
  const white = solid(3, 3, [255, 255, 255, 255]);
  const r = composite([{ data: white, width: 3, height: 3, x: 0, y: 0, opacity: 0.5 }], out3);
  // a = round(0.5 * 255) = 128; out = round((bg * 127 + 255 * 128) / 255)
  const expected = (bg: number) => Math.round((bg * 127 + 255 * 128) / 255);
  assert.deepEqual(pixel(r, 3, 1, 1), [expected(10), expected(20), expected(30), 255]);
  assert.deepEqual(pixel(r, 3, 1, 1), [133, 138, 143, 255]);
});

test("composite: straight alpha of the source is multiplied by opacity", () => {
  const data = solid(1, 1, [255, 0, 0, 128]); // red at alpha 128
  const o = { width: 1, height: 1, background: [0, 0, 255] as [number, number, number] };
  // alpha 128, opacity 1: out = round((0*127 + 255*128)/255) = 128 red; blue = 255*127/255 = 127
  assert.deepEqual([...composite([{ data, width: 1, height: 1, x: 0, y: 0, opacity: 1 }], o)], [128, 0, 127, 255]);
  // alpha 128, opacity 0.5: a = round(128 * 128 / 255) = 64
  assert.deepEqual([...composite([{ data, width: 1, height: 1, x: 0, y: 0, opacity: 0.5 }], o)], [64, 0, 191, 255]);
});

test("composite: layers are placed at x/y and clipped at the frame edges", () => {
  const data = solid(2, 2, [255, 0, 0, 255]);
  const bg = [10, 20, 30, 255];
  // top-left corner of the layer is off-screen: only its bottom-right pixel shows at (0,0)
  let r = composite([{ data, width: 2, height: 2, x: -1, y: -1, opacity: 1 }], out3);
  assert.deepEqual(pixel(r, 3, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(r, 3, 1, 0), bg);
  assert.deepEqual(pixel(r, 3, 0, 1), bg);
  // overflowing right and bottom
  r = composite([{ data, width: 2, height: 2, x: 2, y: 2, opacity: 1 }], out3);
  assert.deepEqual(pixel(r, 3, 2, 2), [255, 0, 0, 255]);
  assert.deepEqual(pixel(r, 3, 1, 2), bg);
  assert.deepEqual(pixel(r, 3, 2, 1), bg);
  // fully off-screen
  r = composite([{ data, width: 2, height: 2, x: 3, y: 0, opacity: 1 }], out3);
  assert.deepEqual(pixel(r, 3, 2, 0), bg);
  // inside, copies the right pixels (per-pixel distinct values)
  const grad = Buffer.from([1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255, 4, 4, 4, 255]);
  r = composite([{ data: grad, width: 2, height: 2, x: 1, y: 1, opacity: 1 }], out3);
  assert.deepEqual([pixel(r, 3, 1, 1)[0], pixel(r, 3, 2, 1)[0], pixel(r, 3, 1, 2)[0], pixel(r, 3, 2, 2)[0]], [1, 2, 3, 4]);
});

test("composite: later layers are drawn on top", () => {
  const red = solid(3, 3, [255, 0, 0, 255]);
  const green = solid(1, 1, [0, 255, 0, 255]);
  const r = composite(
    [
      { data: red, width: 3, height: 3, x: 0, y: 0, opacity: 0.5 },
      { data: green, width: 1, height: 1, x: 1, y: 1, opacity: 1 },
    ],
    out3,
  );
  assert.deepEqual(pixel(r, 3, 1, 1), [0, 255, 0, 255]);
  assert.notDeepEqual(pixel(r, 3, 0, 0), [0, 255, 0, 255]);
  const swapped = composite(
    [
      { data: green, width: 1, height: 1, x: 1, y: 1, opacity: 1 },
      { data: red, width: 3, height: 3, x: 0, y: 0, opacity: 1 },
    ],
    out3,
  );
  assert.equal(swapped.equals(red), true); // red covers green completely
});

test("composite: an opaque full-frame layer on top hides everything below (and is returned as is)", () => {
  const top = solid(3, 3, [9, 9, 9, 255]);
  const r = composite(
    [
      { data: solid(3, 3, [255, 0, 0, 255]), width: 3, height: 3, x: 0, y: 0, opacity: 0.3 },
      { data: top, width: 3, height: 3, x: 0, y: 0, opacity: 1, opaque: true },
    ],
    out3,
  );
  assert.equal(r, top);
});

test("composite: invisible layers (opacity 0) are ignored, inputs are never modified", () => {
  const a = solid(3, 3, [255, 0, 0, 255]);
  const b = solid(3, 3, [0, 0, 255, 255]);
  const copyA = Buffer.from(a);
  const copyB = Buffer.from(b);
  const r = composite(
    [
      { data: a, width: 3, height: 3, x: 0, y: 0, opacity: 0.5 },
      { data: b, width: 3, height: 3, x: 0, y: 0, opacity: 0.4 },
      { data: b, width: 3, height: 3, x: 0, y: 0, opacity: 0 },
    ],
    out3,
  );
  assert.equal(a.equals(copyA), true);
  assert.equal(b.equals(copyB), true);
  assert.notEqual(r, a);
  // deterministic: same inputs, same bytes
  assert.equal(
    r.equals(
      composite(
        [
          { data: a, width: 3, height: 3, x: 0, y: 0, opacity: 0.5 },
          { data: b, width: 3, height: 3, x: 0, y: 0, opacity: 0.4 },
        ],
        out3,
      ),
    ),
    true,
  );
});

test("composite: a buffer of the wrong size is rejected", () => {
  assert.throws(() => composite([{ data: Buffer.alloc(8), width: 3, height: 3, x: 0, y: 0, opacity: 1 }], out3), /bytes/);
});

test("composite: a larger opaque layer sticking out of the frame is clipped, never returned as is", () => {
  const out = { width: 2, height: 1, background: [0, 0, 0] as [number, number, number] };
  const data = Buffer.from([1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255]); // 3x1
  const r = composite([{ data, width: 3, height: 1, x: -1, y: 0, opacity: 1, opaque: true }], out);
  assert.equal(r.length, 8);
  assert.deepEqual([...r], [2, 2, 2, 255, 3, 3, 3, 255]);
  // and it still hides the layers below it
  const below = Buffer.from([9, 9, 9, 255, 9, 9, 9, 255]);
  const r2 = composite([{ data: below, width: 2, height: 1, x: 0, y: 0, opacity: 1 }, { data, width: 3, height: 1, x: -1, y: 0, opacity: 1 }], out);
  assert.deepEqual([...r2], [2, 2, 2, 255, 3, 3, 3, 255]);
});

test("composite: a frame-sized layer that is not opaque is blended (alpha source), result alpha 255", () => {
  const data = solid(3, 3, [200, 100, 0, 0]); // fully transparent
  const r = composite([{ data, width: 3, height: 3, x: 0, y: 0, opacity: 1, opaque: false }], out3);
  assert.notEqual(r, data);
  for (let i = 0; i < 9; i++) assert.deepEqual(pixel(r, 3, i % 3, Math.floor(i / 3)), [10, 20, 30, 255]);
});

test("composite: the result is always opaque, whatever the layers' alpha", () => {
  const layers = [
    { data: solid(2, 2, [50, 60, 70, 10]), width: 2, height: 2, x: 0, y: 0, opacity: 0.7 },
    { data: solid(3, 3, [5, 6, 7, 128]), width: 3, height: 3, x: 1, y: -1, opacity: 1 },
  ];
  const r = composite(layers, out3);
  for (let i = 3; i < r.length; i += 4) assert.equal(r[i], 255);
});
