import assert from "node:assert/strict";
import { test } from "node:test";
import { planLayer, type LayerPlan } from "../../src/compositor/geometry.ts";
import { isAiveError } from "../../src/core/errors.ts";

const L = { width: 1920, height: 1080 }; // 16:9 landscape output
const P = { width: 1080, height: 1920 }; // 9:16 portrait output
const wide = { width: 1920, height: 1080 };
const tall = { width: 1080, height: 1920 };

/** The plan for a fully visible picture: whole source scaled to w x h at (x, y). */
const whole = (src: { width: number; height: number }, width: number, height: number, x: number, y: number): LayerPlan => ({
  srcSize: src, src: { x: 0, y: 0, w: src.width, h: src.height }, width, height, x, y, opacity: 1,
});

test("planLayer: 16:9 into 16:9 is the identity for every fit", () => {
  for (const fit of ["contain", "cover", "stretch"] as const) assert.deepEqual(planLayer(wide, { fit }, L), whole(wide, 1920, 1080, 0, 0));
});

test("planLayer: default fit is contain (undefined transform too)", () => {
  assert.deepEqual(planLayer(tall, undefined, L), planLayer(tall, { fit: "contain" }, L));
});

test("planLayer: contain letterboxes and pillarboxes", () => {
  // height-limited: 607.5 -> 608 wide, centred: (1920-608)/2 = 656
  assert.deepEqual(planLayer(tall, { fit: "contain" }, L), whole(tall, 608, 1080, 656, 0));
  assert.deepEqual(planLayer(wide, { fit: "contain" }, P), whole(wide, 1080, 608, 0, 656));
  assert.deepEqual(planLayer({ width: 640, height: 480 }, undefined, L), whole({ width: 640, height: 480 }, 1440, 1080, 240, 0));
});

test("planLayer: cover crops in source space, rounded outward", () => {
  // 1080x1920 covering 1920x1080: picture 1920 x 3413, top = -1166; visible picture rows 1166..2246
  // -> source rows floor(1166*1920/3413)=655 .. ceil(2246*1920/3413)=1264 (609 rows)
  const plan = planLayer(tall, { fit: "cover" }, L)!;
  assert.deepEqual(plan.src, { x: 0, y: 655, w: 1080, h: 609 });
  assert.equal(plan.width, 1920);
  // sticks out by less than one scaled source pixel (1.78 output px) on each side
  assert.deepEqual([plan.y, plan.y + plan.height], [-2, 1081]);
  const side = planLayer(wide, { fit: "cover" }, P)!;
  assert.equal(side.src.y, 0);
  assert.equal(side.src.h, 1080);
  assert.ok(side.x <= 0 && side.x + side.width >= 1080);
});

test("planLayer: stretch ignores the aspect ratio", () => {
  assert.deepEqual(planLayer(wide, { fit: "stretch" }, P), whole(wide, 1080, 1920, 0, 0));
});

test("planLayer: scale below 1 shrinks around the centre; x and y move it", () => {
  assert.deepEqual(planLayer(wide, { scale: 0.5 }, L), whole(wide, 960, 540, 480, 270));
  assert.deepEqual(planLayer(wide, { scale: 0.5, x: 100, y: -50 }, L), whole(wide, 960, 540, 580, 220));
});

test("planLayer: a 4x zoom on 4K decodes only the visible quarter, never a huge intermediate", () => {
  const plan = planLayer({ width: 3840, height: 2160 }, { scale: 4 }, L)!;
  assert.deepEqual(plan.src, { x: 1440, y: 810, w: 960, h: 540 });
  assert.deepEqual([plan.width, plan.height, plan.x, plan.y], [1920, 1080, 0, 0]);
  // an off-centre zoom: still about one frame of pixels
  const off = planLayer({ width: 3840, height: 2160 }, { scale: 4, x: 333, y: -77 }, L)!;
  assert.ok(off.width <= 1920 + 8 && off.height <= 1080 + 8, JSON.stringify(off));
  assert.ok(off.x <= 0 && off.x > -4 && off.x + off.width >= 1920);
});

test("planLayer: partially off-screen picture keeps only the visible source part", () => {
  // 960x540 picture, centre moved 700 px right: left = 1180, 740 px visible = 1480 source px
  const plan = planLayer(wide, { scale: 0.5, x: 700 }, L)!;
  assert.deepEqual(plan.src, { x: 0, y: 0, w: 1480, h: 1080 });
  assert.deepEqual([plan.width, plan.height, plan.x, plan.y], [740, 540, 1180, 270]);
  const ul = planLayer(wide, { scale: 0.5, x: -700, y: -400 }, L)!;
  assert.deepEqual(ul.src, { x: 440, y: 260, w: 1480, h: 820 });
  assert.deepEqual([ul.width, ul.height, ul.x, ul.y], [740, 410, 0, 0]);
});

test("planLayer: fully off-screen is null", () => {
  assert.equal(planLayer(wide, { scale: 0.5, x: 1440 }, L), null); // left edge exactly at the frame edge
  assert.equal(planLayer(wide, { scale: 0.5, x: 5000 }, L), null);
  assert.equal(planLayer(wide, { scale: 0.5, y: -810 }, L), null);
});

test("planLayer: opacity 0 is null; invalid numbers are TRANSFORM_INVALID", () => {
  assert.equal(planLayer(wide, { opacity: 0 }, L), null);
  assert.equal(planLayer(wide, { opacity: 0.25 }, L)!.opacity, 0.25);
  const bad = [{ opacity: -1 }, { opacity: 7 }, { opacity: Number.NaN }, { scale: 0 }, { scale: -2 }, { scale: Number.NaN }, { scale: 1000 },
    { x: Number.NaN }, { y: Infinity }, { fit: "fill" as "contain" }, { x: "3" as unknown as number }];
  for (const t of bad) assert.throws(() => planLayer(wide, t, L), (e) => isAiveError(e) && e.code === "TRANSFORM_INVALID" && e.hint.length > 0, JSON.stringify(t));
});

test("planLayer: the picture is never smaller than one pixel", () => {
  const plan = planLayer(wide, { scale: 0.0001 }, L)!;
  assert.deepEqual([plan.width, plan.height, plan.x, plan.y], [1, 1, 960, 540]);
  assert.deepEqual(plan.src, { x: 0, y: 0, w: 1920, h: 1080 });
});

test("planLayer: anamorphic sources use their display size", () => {
  // 32x16 coded with SAR 1:2 is 16x16 on screen: contain in a square frame fills it
  assert.deepEqual(planLayer({ width: 16, height: 16 }, undefined, { width: 64, height: 64 }), whole({ width: 16, height: 16 }, 64, 64, 0, 0));
});

test("planLayer: no negative zero in the output", () => {
  const plan = planLayer({ width: 100, height: 100 }, { x: 0, y: -0 }, { width: 101, height: 101 })!;
  for (const v of [plan.x, plan.y, plan.src.x, plan.src.y]) assert.ok(!Object.is(v, -0));
});

test("planLayer: a tiny source zoomed far would need a huge intermediate: TRANSFORM_INVALID, before anything runs", () => {
  const uhd = { width: 3840, height: 2160 };
  // 16x16 stretched to 4K and zoomed 100x: one source pixel is 24000x13500 output pixels
  assert.throws(() => planLayer({ width: 16, height: 16 }, { fit: "stretch", scale: 100 }, uhd),
    (e) => isAiveError(e) && e.code === "TRANSFORM_INVALID" && /intermediate/.test(e.message) && /scale/.test(e.hint));
  // a big zoom on a real source stays bounded and is fine
  const ok = planLayer({ width: 1920, height: 1080 }, { scale: 100 }, uhd)!;
  assert.ok(ok.width * ok.height <= 4 * uhd.width * uhd.height);
});
