/** `pluginProgress`: throttled rewritten line on a terminal, one plain line per 10 % step otherwise. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginProgress } from "../../src/cli/output.ts";

test("off a terminal: one stderr line per 10 % step and label, clamped", () => {
  const lines: string[] = [];
  const report = pluginProgress({ tty: false, log: (l) => lines.push(l), write: () => assert.fail("no terminal output") });
  for (const f of [0, 0.02, 0.1, 0.19, 0.5, 0.5, 2]) report("transcribe m1", f);
  report("index m2", 0.3);
  assert.deepEqual(lines, ["transcribe m1 0%", "transcribe m1 10%", "transcribe m1 50%", "transcribe m1 100%", "index m2 30%"]);
});

test("on a terminal: rewritten line, at most every 100 ms, the final 100 % always shown", () => {
  const shown: (string | null)[] = [];
  let t = 0;
  const report = pluginProgress({ tty: true, now: () => t, write: (s) => shown.push(s), log: () => assert.fail("no log lines on a terminal") });
  report("x", 0);
  t = 50;
  report("x", 0.2);
  t = 150;
  report("x", 0.4);
  t = 151;
  report("x", 1);
  assert.deepEqual(shown, ["x 0%", "x 40%", "x 100%"]);
});

test("a step backwards (work restarted) is shown again; NaN and Infinity count as 0", () => {
  const lines: string[] = [];
  const report = pluginProgress({ tty: false, log: (l) => lines.push(l) });
  for (const f of [0.5, 0.5, 0.2, 0.2, 0.3, Number.NaN, Infinity, -Infinity]) report("x", f);
  assert.deepEqual(lines, ["x 50%", "x 20%", "x 30%", "x 0%"]);
});
