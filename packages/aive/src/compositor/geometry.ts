/**
 * Layer geometry: where a clip's picture lands in the output frame, and which part of the source
 * has to be decoded for it. Pure integer-pixel maths, no I/O, so the same transform always gives
 * the same plan (SPEC.md §3.3, determinism).
 *
 * Plan = crop the visible source rectangle first (in source pixels, rounded outward), then scale only
 * that rectangle to its size on screen. So a 4× zoom into a 4K picture decodes and scales about one
 * output frame's worth of pixels, never a 15360×8640 intermediate. Because the source rectangle is
 * rounded outward to whole source pixels, the layer may stick out of the frame by less than one
 * scaled source pixel; the compositor clips it.
 *
 * Rotation and crop transforms (later phases) slot in by extending {@link planLayer}'s input.
 */
import { AiveError } from "../core/errors.ts";
import type { Transform } from "../core/types.ts";

/** Width and height in pixels. */
export interface Size {
  width: number;
  height: number;
}

/** How to turn one source frame into one layer. */
export interface LayerPlan {
  /** Display size of the source picture (square pixels, after rotation) that `src` refers to. */
  srcSize: Size;
  /** Source rectangle to decode, in display pixels of the source: integers, inside the picture. */
  src: { x: number; y: number; w: number; h: number };
  /** Size the source rectangle is scaled to: the layer's size in output pixels (>= 1). */
  width: number;
  height: number;
  /** Output position of the layer's top-left pixel (may be slightly off the frame, never fully). */
  x: number;
  y: number;
  /** 0 < opacity <= 1. */
  opacity: number;
}

/** Largest allowed `scale`. */
export const MAX_SCALE = 100;
/** Largest decoded layer, as a multiple of the output frame's area (a tiny source zoomed far would be huge). */
export const MAX_LAYER_AREA = 4;

/** `Math.round` that never returns -0 (halves round towards +infinity). */
const round = (n: number): number => Math.round(n) + 0;

function invalid(field: string, value: unknown, rule: string): AiveError {
  return new AiveError("TRANSFORM_INVALID", `Transform ${field} ${JSON.stringify(value) ?? String(value)} is invalid: ${rule}.`,
    `Fix the clip's transform.${field}: ${rule}.`, { field, value });
}

/**
 * Checks a transform's numbers and returns them with defaults filled in.
 * @throws AiveError TRANSFORM_INVALID for an unknown fit, NaN/infinite numbers, `scale` <= 0 or
 *   above {@link MAX_SCALE}, or `opacity` outside 0..1.
 */
export function checkTransform(t: Transform | undefined): Required<Transform> {
  const fit = t?.fit ?? "contain";
  if (fit !== "contain" && fit !== "cover" && fit !== "stretch") throw invalid("fit", fit, 'use "contain", "cover" or "stretch"');
  const num = (field: "scale" | "x" | "y" | "opacity", def: number): number => {
    const v = t?.[field] ?? def;
    if (typeof v !== "number" || !Number.isFinite(v)) throw invalid(field, v, "it must be a finite number");
    return v;
  };
  const scale = num("scale", 1);
  if (!(scale > 0 && scale <= MAX_SCALE)) throw invalid("scale", scale, `it must be above 0 and at most ${MAX_SCALE}`);
  const opacity = num("opacity", 1);
  if (!(opacity >= 0 && opacity <= 1)) throw invalid("opacity", opacity, "it must be between 0 and 1");
  return { fit, scale, x: num("x", 0), y: num("y", 0), opacity };
}

/**
 * Plans the placement of a source picture of display size `src` in an output frame `out`.
 * Fit (default contain) gives the fitted size, `scale` multiplies it (rounded to whole pixels, at
 * least 1), the picture is centred and moved by `x`/`y` (rounded, halves up). Only the visible part is
 * decoded: its source rectangle is rounded outward to whole source pixels and scaled to its on-screen
 * size; positions are within half an output pixel of the exact placement.
 * @returns null when nothing is visible (fully off-screen, or opacity 0).
 * @throws AiveError TRANSFORM_INVALID, see {@link checkTransform}, and when the layer to decode would
 *   exceed {@link MAX_LAYER_AREA} times the frame's area.
 */
export function planLayer(src: Size, transform: Transform | undefined, out: Size): LayerPlan | null {
  const t = checkTransform(transform);
  if (t.opacity === 0) return null;

  // Fitted size as exact fractions of integers; the limiting side is picked by cross-multiplying.
  const widthLimited = out.width * src.height <= out.height * src.width;
  let fitW: number;
  let fitH: number;
  if (t.fit === "stretch") {
    fitW = out.width;
    fitH = out.height;
  } else if (widthLimited === (t.fit === "contain")) {
    fitW = out.width; // contain & width-limited, or cover & height-limited
    fitH = (src.height * out.width) / src.width;
  } else {
    fitH = out.height;
    fitW = (src.width * out.height) / src.height;
  }
  // Whole scaled picture: picW x picH output pixels with its top-left at (left, top).
  const picW = Math.max(1, round(fitW * t.scale));
  const picH = Math.max(1, round(fitH * t.scale));
  const left = round((out.width - picW) / 2 + t.x);
  const top = round((out.height - picH) / 2 + t.y);

  const axis = (start: number, pic: number, outLen: number, srcLen: number): { s0: number; s1: number; o0: number; o1: number } | null => {
    const v0 = Math.max(0, start) - start; // visible part of the picture, in picture pixels
    const v1 = Math.min(outLen, start + pic) - start;
    if (v1 <= v0) return null;
    // Source pixels covering it, rounded outward. Products of integers are exact, so floor/ceil are too.
    const s0 = Math.floor((v0 * srcLen) / pic);
    const s1 = Math.min(srcLen, Math.ceil((v1 * srcLen) / pic));
    const o0 = start + round((s0 * pic) / srcLen);
    const o1 = Math.max(o0 + 1, start + round((s1 * pic) / srcLen));
    return { s0, s1, o0, o1 };
  };
  const h = axis(left, picW, out.width, src.width);
  const v = axis(top, picH, out.height, src.height);
  if (!h || !v) return null;
  const area = (h.o1 - h.o0) * (v.o1 - v.o0);
  if (area > MAX_LAYER_AREA * out.width * out.height) {
    throw new AiveError("TRANSFORM_INVALID",
      `Transform scale ${t.scale} on a ${src.width}x${src.height} source needs a ${h.o1 - h.o0}x${v.o1 - v.o0} intermediate picture, more than ${MAX_LAYER_AREA}x the ${out.width}x${out.height} frame.`,
      "Lower the clip's transform.scale (each source pixel would cover a large part of the frame), or use a higher-resolution source.",
      { field: "scale", value: t.scale, width: h.o1 - h.o0, height: v.o1 - v.o0 });
  }

  return {
    srcSize: { width: src.width, height: src.height },
    src: { x: h.s0, y: v.s0, w: h.s1 - h.s0, h: v.s1 - v.s0 },
    width: h.o1 - h.o0,
    height: v.o1 - v.o0,
    x: h.o0,
    y: v.o0,
    opacity: t.opacity,
  };
}
