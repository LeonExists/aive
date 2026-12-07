/**
 * Pure RGBA compositing: "over" blending of layers onto an opaque background, in integer maths.
 * No I/O, no floating point in the pixel loops, so the same layers give the same bytes everywhere
 * (golden frames, SPEC.md §3.3).
 *
 * Blending rule per colour channel: `out = div255(dst * (255 - a) + src * a)` with
 * `a = div255(srcAlpha * o)` and `o = round(opacity * 255)`; `div255` is exact rounding of x / 255.
 * The result is always fully opaque (alpha 255).
 *
 * Buffers are read-only on both sides: inputs are never modified, and the result may be one of the
 * input buffers (fast path) or a buffer the caller also holds elsewhere (a video reader yields the
 * same buffer for repeated frames). Never draw into a frame in place; copy it first.
 */
import { AiveError } from "../core/errors.ts";

/** One picture to draw, straight (non-premultiplied) RGBA, `width * height * 4` bytes. */
export interface CompositeLayer {
  data: Buffer;
  width: number;
  height: number;
  /** Position of the layer's top-left pixel in the output frame (may be negative / off the edge). */
  x: number;
  y: number;
  /** 0..1, multiplies the layer's own alpha. */
  opacity: number;
  /**
   * True when every alpha byte is 255 (decoded frames of media without alpha). Trusted, not checked:
   * set it only for such pictures. Unset: the alpha channel is scanned when it matters.
   */
  opaque?: boolean;
}

/** The output frame: size and the colour behind all layers. */
export interface CompositeTarget {
  width: number;
  height: number;
  background: [number, number, number];
}

/** `round(x / 255)` for integers 0..65025, exactly (no ties exist). */
export function div255(x: number): number {
  return ((x + 128) * 257) >> 16;
}

/** Parses `#RRGGBB` (case-insensitive) into [r, g, b]. Throws COLOR_INVALID. */
export function parseHexColor(hex: string): [number, number, number] {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) {
    throw new AiveError("COLOR_INVALID", `Cannot read "${hex}" as a colour.`, `Write colours as #RRGGBB, e.g. "#1a1a2e".`, { value: hex });
  }
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

/** A layer reduced to what the blending loops need. */
interface Prepared {
  layer: CompositeLayer;
  /** Visible rectangle in output coordinates [x0, x1) x [y0, y1). */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Opacity in 0..255 (>= 1). */
  o: number;
  /** All alpha bytes are 255. */
  opaque: boolean;
}

/** True when every alpha byte of an RGBA buffer is 255. */
function allOpaque(data: Buffer): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

/** Clips a layer to the frame; null when it contributes nothing. */
function prepare(layer: CompositeLayer, out: CompositeTarget): Prepared | null {
  if (layer.data.length !== layer.width * layer.height * 4) {
    throw new RangeError(`composite: layer buffer has ${layer.data.length} bytes, expected ${layer.width * layer.height * 4} for ${layer.width}x${layer.height} RGBA.`);
  }
  const o = Math.round(Math.min(1, layer.opacity) * 255);
  if (!(o > 0)) return null;
  const x = Math.round(layer.x);
  const y = Math.round(layer.y);
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(out.width, x + layer.width);
  const y1 = Math.min(out.height, y + layer.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { layer, x0, y0, x1, y1, o, opaque: layer.opaque ?? false };
}

/** True when `p` hides everything below it: covers the whole frame, opacity 1, no transparent pixel. */
function coversFrame(p: Prepared, out: CompositeTarget): boolean {
  if (p.o !== 255 || p.x0 !== 0 || p.y0 !== 0 || p.x1 !== out.width || p.y1 !== out.height) return false;
  p.opaque ||= allOpaque(p.layer.data); // a layer larger than the frame may hide holes off-screen: harmless, still a correct answer
  return p.opaque;
}

/** True when the layer's buffer *is* the finished frame: exactly frame-sized at (0, 0) and hiding everything. */
function isWholeFrame(p: Prepared, out: CompositeTarget): boolean {
  const { layer } = p;
  return layer.width === out.width && layer.height === out.height && Math.round(layer.x) === 0 && Math.round(layer.y) === 0 && coversFrame(p, out);
}

/** Draws one prepared layer onto the (opaque) frame buffer `dst`. */
function blend(dst: Buffer, out: CompositeTarget, p: Prepared): void {
  const { layer, x0, y0, x1, y1, o } = p;
  const src = layer.data;
  const dx = Math.round(layer.x);
  const dy = Math.round(layer.y);
  const rowBytes = (x1 - x0) * 4;
  p.opaque ||= allOpaque(src);
  for (let y = y0; y < y1; y++) {
    let si = ((y - dy) * layer.width + (x0 - dx)) * 4;
    let di = (y * out.width + x0) * 4;
    if (o === 255 && p.opaque) {
      src.copy(dst, di, si, si + rowBytes);
    } else if (p.opaque) {
      // constant alpha for the whole row
      const inv = 255 - o;
      for (let end = di + rowBytes; di < end; di += 4, si += 4) {
        dst[di] = div255(dst[di]! * inv + src[si]! * o);
        dst[di + 1] = div255(dst[di + 1]! * inv + src[si + 1]! * o);
        dst[di + 2] = div255(dst[di + 2]! * inv + src[si + 2]! * o);
      }
    } else {
      for (let end = di + rowBytes; di < end; di += 4, si += 4) {
        const a = o === 255 ? src[si + 3]! : div255(src[si + 3]! * o);
        if (a === 0) continue;
        if (a === 255) {
          dst[di] = src[si]!;
          dst[di + 1] = src[si + 1]!;
          dst[di + 2] = src[si + 2]!;
        } else {
          const inv = 255 - a;
          dst[di] = div255(dst[di]! * inv + src[si]! * a);
          dst[di + 1] = div255(dst[di + 1]! * inv + src[si + 1]! * a);
          dst[di + 2] = div255(dst[di + 2]! * inv + src[si + 2]! * a);
        }
      }
    }
  }
}

/**
 * Composites `layers` (bottom first) over `out.background` into an RGBA frame, alpha 255.
 * Layers below the topmost layer that hides the whole frame are skipped. Fast path: when that layer
 * is the top of the visible stack and its buffer is exactly the frame (frame-sized at (0, 0), opaque,
 * opacity 1), **that buffer itself is returned**, so treat inputs and the result as read-only.
 * Inputs are never modified.
 */
export function composite(layers: CompositeLayer[], out: CompositeTarget): Buffer {
  const visible: Prepared[] = [];
  for (const layer of layers) {
    const p = prepare(layer, out);
    if (p) visible.push(p);
  }
  let first = 0;
  for (let i = visible.length - 1; i >= 0; i--) {
    if (coversFrame(visible[i]!, out)) {
      first = i;
      break;
    }
  }
  const base = visible[first];
  if (base && first === visible.length - 1 && isWholeFrame(base, out)) return base.layer.data; // fast path

  const frame = Buffer.allocUnsafe(out.width * out.height * 4);
  if (base && isWholeFrame(base, out)) {
    base.layer.data.copy(frame);
    first++;
  } else {
    const [r, g, b] = out.background;
    frame.fill(Buffer.from([r, g, b, 255]));
  }
  for (let i = first; i < visible.length; i++) blend(frame, out, visible[i]!);
  return frame;
}
