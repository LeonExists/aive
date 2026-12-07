import { test } from "node:test";
import assert from "node:assert/strict";
import { AiveError } from "../../src/core/errors.ts";
import { MIGRATIONS, migrate, type Migration } from "../../src/core/migrate.ts";
import { SCHEMA_VERSION } from "../../src/core/types.ts";

const chain: Migration[] = [
  { from: "0.8", to: "0.9", describe: "rename clips.src to clips.media", up: (d) => ({ ...d, step1: true }) },
  { from: "0.9", to: SCHEMA_VERSION, describe: "add output.fps default", up: (d) => ({ ...d, step2: true }) },
];

test("no built-in migrations exist yet", () => {
  assert.deepEqual(MIGRATIONS, []);
});

test("current version passes through unchanged", () => {
  const doc = { aive: SCHEMA_VERSION, x: 1 };
  const r = migrate(doc);
  assert.equal(r.doc, doc);
  assert.deepEqual(r.applied, []);
  assert.equal(r.from, SCHEMA_VERSION);
  assert.equal(r.to, SCHEMA_VERSION);
});

test("chains migrations up to the current version without mutating the input", () => {
  const doc = { aive: "0.8", nested: { a: 1 } };
  const copy = structuredClone(doc);
  const r = migrate(doc, chain);
  assert.deepEqual(doc, copy);
  assert.deepEqual(r.doc, { aive: SCHEMA_VERSION, nested: { a: 1 }, step1: true, step2: true });
  assert.equal(r.from, "0.8");
  assert.equal(r.to, SCHEMA_VERSION);
  assert.deepEqual(r.applied, ["rename clips.src to clips.media", "add output.fps default"]);
});

test("starts mid-chain", () => {
  const r = migrate({ aive: "0.9" }, chain);
  assert.deepEqual(r.applied, ["add output.fps default"]);
});

test("newer major version throws PROJECT_VERSION_NEWER", () => {
  assert.throws(
    () => migrate({ aive: "99.0" }),
    (e) => e instanceof AiveError && e.code === "PROJECT_VERSION_NEWER" && /newer aive/.test(e.message) && e.hint.length > 0,
  );
});

test("unknown older version throws PROJECT_VERSION_UNKNOWN", () => {
  assert.throws(
    () => migrate({ aive: "0.1" }, chain),
    (e) => e instanceof AiveError && e.code === "PROJECT_VERSION_UNKNOWN",
  );
});

test("a cyclic migration list does not loop forever", () => {
  const loop: Migration[] = [{ from: "0.1", to: "0.1", describe: "loop", up: (d) => d }];
  assert.throws(() => migrate({ aive: "0.1" }, loop), (e) => e instanceof AiveError && e.code === "PROJECT_VERSION_UNKNOWN");
});

test("missing or invalid version and non-objects throw AiveError", () => {
  for (const bad of [{}, { aive: 3 }, { aive: "x" }, null, [], "str"]) {
    assert.throws(() => migrate(bad), (e) => e instanceof AiveError && e.hint.length > 0, JSON.stringify(bad));
  }
});
