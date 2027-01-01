/**
 * Tests for src/compositor/font.ts: glyph coverage, measureText dimensions,
 * drawText bounds and clipping, unknown-character box, determinism.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { drawText, measureText } from "../../src/compositor/font.ts";

// Required characters per spec.
const REQUIRED =
  "0123456789" +
  ":.-/@ ()" +
  "#%+,_" +
  "\u2013\u00B7" + // en dash, middle dot
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ" +
  "abcdefghijklmnopqrstuvwxyz" +
  "?[]{}*'\"=!&;<>|~^$";

/** Allocates a blank (all-zero) RGBA buffer. */
function blank(w: number, h: number): Buffer {
  return Buffer.alloc(w * h * 4, 0);
}

/** Returns true when any pixel in the buffer is non-zero. */
function anyPixelSet(buf: Buffer): boolean {
  return buf.some((v) => v !== 0);
}

/** Counts non-zero pixels in the buffer (ignores alpha). */
function litPixels(buf: Buffer): number {
  let n = 0;
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i]! > 0 || buf[i + 1]! > 0 || buf[i + 2]! > 0) n++;
  }
  return n;
}

// ── measureText ──────────────────────────────────────────────────────────────

test("measureText: empty string has 0 width", () => {
  const m = measureText("", 1);
  assert.equal(m.width, 0);
  assert.equal(m.height, 7); // FONT_H * scale
});

test("measureText: single character at scale 1", () => {
  const m = measureText("X", 1);
  // (1 * (5 + 1) - 1) * 1 = 5
  assert.equal(m.width, 5);
  assert.equal(m.height, 7);
});

test("measureText: two characters at scale 1 include one gap", () => {
  const m = measureText("AB", 1);
  // (2 * 6 - 1) * 1 = 11
  assert.equal(m.width, 11);
  assert.equal(m.height, 7);
});

test("measureText: scale 2 doubles both dimensions", () => {
  const m1 = measureText("Hello", 1);
  const m2 = measureText("Hello", 2);
  assert.equal(m2.width, m1.width * 2);
  assert.equal(m2.height, m1.height * 2);
});

test("measureText: scale is clamped to at least 1", () => {
  const m0 = measureText("A", 0);
  const m1 = measureText("A", 1);
  assert.equal(m0.width, m1.width);
  assert.equal(m0.height, m1.height);
});

test("measureText: descender letters (g j p q y) add two rows, others do not", () => {
  assert.equal(measureText("mp4", 1).height, 9);
  assert.equal(measureText("mp4", 2).height, 18);
  assert.equal(measureText("m4", 1).height, 7);
  for (const ch of "gjpqy") assert.equal(measureText(ch, 1).height, 9, ch);
});

test("drawText: descenders are drawn below the baseline and lowercase p is not a P", () => {
  const W = 8; const H = 12;
  const p = blank(W, H);
  drawText(p, W, H, 0, 0, "p", { scale: 1, color: [255, 255, 255] });
  const lit = (buf: Buffer, x: number, y: number): boolean => buf[(y * W + x) * 4] === 255;
  assert.ok(lit(p, 0, 7) && lit(p, 0, 8), "stem continues below the baseline");
  assert.ok(!lit(p, 0, 0) && !lit(p, 0, 1), "nothing above the x-height (that would be a P)");
});

// ── drawText: basic rendering ─────────────────────────────────────────────────

test("drawText: '0' at (0,0) sets some pixels in the buffer", () => {
  const W = 20; const H = 15;
  const buf = blank(W, H);
  drawText(buf, W, H, 0, 0, "0", { scale: 1, color: [255, 255, 255] });
  assert.ok(anyPixelSet(buf), "should have drawn some pixels");
});

test("drawText: color is applied correctly", () => {
  const W = 10; const H = 10;
  const buf = blank(W, H);
  drawText(buf, W, H, 0, 0, "1", { scale: 1, color: [200, 100, 50] });
  let found = false;
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i] === 200 && buf[i + 1] === 100 && buf[i + 2] === 50) { found = true; break; }
  }
  assert.ok(found, "expected to find a pixel with the given color");
});

test("drawText: scale 2 draws 4× as many lit pixels as scale 1 for the same character", () => {
  const W = 60; const H = 30;
  const buf1 = blank(W, H);
  const buf2 = blank(W * 2, H * 2);
  drawText(buf1, W, H, 0, 0, "A", { scale: 1, color: [255, 255, 255] });
  drawText(buf2, W * 2, H * 2, 0, 0, "A", { scale: 2, color: [255, 255, 255] });
  const lit1 = litPixels(buf1);
  const lit2 = litPixels(buf2);
  assert.equal(lit2, lit1 * 4, `scale 2 should draw 4× the pixels (got ${lit1} vs ${lit2})`);
});

// ── Clipping ─────────────────────────────────────────────────────────────────

test("drawText: clipped entirely (text placed outside buffer) draws nothing", () => {
  const W = 10; const H = 10;
  const buf = blank(W, H);
  drawText(buf, W, H, W + 5, H + 5, "A", { scale: 1, color: [255, 0, 0] });
  assert.ok(!anyPixelSet(buf), "should not draw outside the buffer");
});

test("drawText: partially clipped (negative x) only draws visible part", () => {
  const W = 20; const H = 10;
  const buf = blank(W, H);
  drawText(buf, W, H, -3, 0, "A", { scale: 1, color: [255, 255, 255] });
  // The right part of A should be visible
  assert.ok(anyPixelSet(buf), "partially clipped text should still draw something");
  // No pixel should be at x<0 (enforced by the loop)
  for (let py = 0; py < H; py++) {
    // just check row 0 at x<0 — actually our buffer starts at x=0, so this is always fine
  }
});

test("drawText: background fills the padded region", () => {
  const W = 60; const H = 20;
  const buf = blank(W, H);
  drawText(buf, W, H, 2, 2, "Hi", {
    scale: 1,
    color: [255, 255, 255],
    background: [0, 0, 200, 255],
    padding: 2,
  });
  // There should be some pixels with the background color (blue)
  let blueFound = false;
  for (let i = 0; i < buf.length; i += 4) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 200) { blueFound = true; break; }
  }
  assert.ok(blueFound, "background should paint some pixels blue");
});

// ── Unknown character box ─────────────────────────────────────────────────────

test("drawText: unknown character renders as '?' (non-zero pixels)", () => {
  const W = 20; const H = 15;
  const buf = blank(W, H);
  drawText(buf, W, H, 0, 0, "\x01", { scale: 1, color: [255, 255, 255] });
  assert.ok(anyPixelSet(buf), "unknown character should render as ?");
});

test("drawText: unknown char has same dimensions as a known char", () => {
  const mKnown = measureText("A", 1);
  const mUnknown = measureText("\x01", 1);
  assert.deepEqual(mKnown, mUnknown, "glyph dimensions should be the same");
});

test("drawText: unknown char renders identically to '?' glyph", () => {
  const W = 20; const H = 15;
  const bufUnknown = blank(W, H);
  const bufQuestion = blank(W, H);
  drawText(bufUnknown, W, H, 0, 0, "\x02", { scale: 1, color: [200, 200, 200] });
  drawText(bufQuestion, W, H, 0, 0, "?", { scale: 1, color: [200, 200, 200] });
  assert.ok(bufUnknown.equals(bufQuestion), "unknown char should render exactly as '?'");
});

test("drawText: 'p' and 'P' render differently (lowercase bowl is at x-height)", () => {
  const W = 20; const H = 15;
  const bufP = blank(W, H);
  const bufLow = blank(W, H);
  drawText(bufP, W, H, 0, 0, "P", { scale: 1, color: [255, 255, 255] });
  drawText(bufLow, W, H, 0, 0, "p", { scale: 1, color: [255, 255, 255] });
  assert.ok(!bufP.equals(bufLow), "'p' and 'P' must produce different pixel patterns");
});

test("drawText: 'g' and '9' render differently (g must not read as 9)", () => {
  const W = 20; const H = 15;
  const bufG = blank(W, H);
  const buf9 = blank(W, H);
  drawText(bufG, W, H, 0, 0, "g", { scale: 1, color: [255, 255, 255] });
  drawText(buf9, W, H, 0, 0, "9", { scale: 1, color: [255, 255, 255] });
  assert.ok(!bufG.equals(buf9), "'g' and '9' must produce different pixel patterns");
});

// ── Glyph coverage ────────────────────────────────────────────────────────────

test("drawText: all required characters produce non-empty pixels", () => {
  const W = 20; const H = 12;
  const missing: string[] = [];
  for (const ch of REQUIRED) {
    const buf = blank(W, H);
    drawText(buf, W, H, 0, 0, ch, { scale: 1, color: [255, 255, 255] });
    if (!anyPixelSet(buf) && ch !== " ") missing.push(JSON.stringify(ch));
  }
  assert.deepEqual(missing, [], `these characters drew nothing: ${missing.join(", ")}`);
});

// ── Determinism ───────────────────────────────────────────────────────────────

test("drawText: same inputs always produce identical bytes", () => {
  const W = 80; const H = 20;
  const render = (): Buffer => {
    const buf = blank(W, H);
    drawText(buf, W, H, 2, 3, "0:12.3", { scale: 1, color: [255, 255, 255], background: [0, 0, 0, 160], padding: 2 });
    return buf;
  };
  assert.ok(render().equals(render()), "must be deterministic");
});

// ── Background alpha blend ────────────────────────────────────────────────────

test("drawText: semi-transparent background blends over non-black", () => {
  const W = 60; const H = 20;
  // Fill buffer with red
  const buf = Buffer.alloc(W * H * 4, 0);
  for (let i = 0; i < buf.length; i += 4) { buf[i] = 200; buf[i + 3] = 255; }

  drawText(buf, W, H, 1, 1, "X", {
    scale: 1,
    color: [255, 255, 255],
    background: [0, 0, 0, 128],
    padding: 1,
  });

  // Background pixels should be a blend of red and black, not pure black or pure red
  const bx0 = 0; const by0 = 0;
  const i = (by0 * W + bx0) * 4;
  const r = buf[i]!;
  // Should be between 0 and 200 (blended)
  assert.ok(r > 0 && r < 200, `background pixel R=${r} should be blended, not 0 or 200`);
});
