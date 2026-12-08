import assert from "node:assert/strict";
import { test } from "node:test";
import { limiter } from "../../src/core/limiter.ts";

test("limiter: never more than n tasks at once, all of them run", async () => {
  const limit = limiter(3);
  let running = 0;
  let peak = 0;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => limit(async () => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 2));
    running--;
    return i;
  })));
  assert.equal(peak, 3);
  assert.deepEqual(results, Array.from({ length: 20 }, (_, i) => i));
});
