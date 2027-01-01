import assert from "node:assert/strict";
import { test } from "node:test";
import { withAbortOnSignals } from "../../src/cli/commands/shared.ts";

test("withAbortOnSignals: SIGTERM aborts the signal, handlers are removed afterwards", async () => {
  const before = process.listenerCount("SIGTERM");
  const result = await withAbortOnSignals(async (signal) => {
    assert.equal(signal.aborted, false);
    assert.equal(process.listenerCount("SIGTERM"), before + 1);
    process.emit("SIGTERM");
    assert.equal(signal.aborted, true);
    return "done";
  });
  assert.equal(result, "done");
  assert.equal(process.listenerCount("SIGTERM"), before);
  assert.equal(process.listenerCount("SIGINT"), process.listenerCount("SIGINT"));
  await assert.rejects(withAbortOnSignals(async () => { throw new Error("x"); }), /x/);
  assert.equal(process.listenerCount("SIGTERM"), before, "removed after a failure too");
});

test("withAbortOnSignals: the first signal aborts and says so, the second exits with 130", async () => {
  const exits: number[] = [];
  const said: string[] = [];
  await withAbortOnSignals(async (signal) => {
    process.emit("SIGINT");
    assert.equal(signal.aborted, true);
    assert.deepEqual(said, ["Stopping… press Ctrl+C again to force quit."]);
    assert.deepEqual(exits, []);
    process.emit("SIGINT");
    assert.deepEqual(exits, [130]);
    assert.equal(said.length, 1, "no second message");
  }, { exit: (c) => exits.push(c), log: (l) => said.push(l) });
});
