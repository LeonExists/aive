import { test } from "node:test";
import assert from "node:assert/strict";
import { closest, didYouMean, editDistance } from "../../src/core/suggest.ts";

test("editDistance counts insertions, deletions and substitutions", () => {
  assert.equal(editDistance("", "abc"), 3);
  assert.equal(editDistance("kitten", "sitting"), 3);
  assert.equal(editDistance("same", "same"), 0);
});

test("closest finds typos and transpositions, ignores far words", () => {
  assert.equal(closest("medai", ["media", "id"]), "media");
  assert.equal(closest("ot", ["in", "out", "at"]), "out");
  assert.equal(closest("zzzzzz", ["media", "tracks"]), undefined);
});

test("didYouMean formats a hint or returns empty", () => {
  assert.equal(didYouMean("trakcs", ["tracks"]), " Did you mean `tracks`?");
  assert.equal(didYouMean("qqqq", ["tracks"]), "");
});
