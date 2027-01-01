import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { AiveError } from "../../src/core/errors.ts";
import { runProcess } from "../../src/engine/process.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";

const node = process.execPath;
const code = (c: string) => (e: unknown): boolean => e instanceof AiveError && e.code === c && e.hint.length > 0;

describe("runProcess", () => {
  test("delivers stdout and stderr lines (\\r and \\n), returns the exit code and stderr tail", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const r = await runProcess(node, ["-e", `process.stdout.write("a\\nb\\r\\nc"); process.stderr.write("x\\ry\\nz"); process.exit(3)`], {
      onStdoutLine: (l) => out.push(l),
      onStderrLine: (l) => err.push(l),
    });
    assert.deepEqual(out, ["a", "b", "c"]);
    assert.deepEqual(err, ["x", "y", "z"]);
    assert.deepEqual([r.code, r.stderrTail], [3, "x\ny\nz"]);
  });

  test("onStdoutChunk delivers raw binary stdout (alone or together with onStdoutLine)", async () => {
    const chunks: Buffer[] = [];
    const lines: string[] = [];
    await runProcess(node, ["-e", `process.stdout.write(Buffer.from([0, 255, 10, 128, 13, 7]))`], { onStdoutChunk: (c) => void chunks.push(c) });
    assert.deepEqual([...Buffer.concat(chunks)], [0, 255, 10, 128, 13, 7]);
    chunks.length = 0;
    await runProcess(node, ["-e", `process.stdout.write("a\\nb")`], { onStdoutChunk: (c) => void chunks.push(c), onStdoutLine: (l) => lines.push(l) });
    assert.equal(Buffer.concat(chunks).toString(), "a\nb");
    assert.deepEqual(lines, ["a", "b"]);
  });

  test("a Promise returned from onStdoutChunk pauses stdout until it settles (backpressure)", async () => {
    const seen: number[] = [];
    let release: (() => void) | undefined;
    const started = Date.now();
    const run = runProcess(node, ["-e", `process.stdout.write("a"); setTimeout(() => process.stdout.write("b"), 50)`], {
      onStdoutChunk: () => {
        seen.push(Date.now() - started);
        return seen.length === 1 ? new Promise<void>((resolve) => (release = resolve)) : undefined;
      },
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(seen.length, 1, "the second chunk waits while the first is pending");
    release?.();
    await run;
    assert.equal(seen.length, 2);
  });

  test("skipInTail hides lines from the tail but not from onStderrLine; the tail is capped", async () => {
    const seen: string[] = [];
    const r = await runProcess(node, ["-e", `for (let i = 0; i < 10; i++) console.error((i % 2 ? "noise " : "keep ") + i)`], {
      onStderrLine: (l) => seen.push(l),
      skipInTail: (l) => l.startsWith("noise"),
      tailLines: 3,
    });
    assert.equal(seen.length, 10);
    assert.equal(r.stderrTail, "keep 4\nkeep 6\nkeep 8");
  });

  test("cwd and env reach the child", async () => {
    const out: string[] = [];
    await runProcess(node, ["-e", `console.log(process.cwd() + "|" + process.env.AIVE_T)`], { cwd: process.cwd(), env: { ...process.env, AIVE_T: "yes" }, onStdoutLine: (l) => out.push(l) });
    assert.equal(out[0], `${process.cwd()}|yes`);
  });

  test("a missing program is TOOL_NOT_FOUND naming the tool", async () => {
    await assert.rejects(runProcess("aive-no-such-tool", []), (e) => code("TOOL_NOT_FOUND")(e) && /aive-no-such-tool/.test((e as Error).message) && /dev-setup|doctor/.test((e as AiveError).hint));
  });

  test("abort stops the process (also before it starts); timeout does too", async () => {
    const stop = new AbortController();
    const running = runProcess(node, ["-e", "setTimeout(() => {}, 60000)"], { signal: stop.signal });
    setTimeout(() => stop.abort(), 100);
    await assert.rejects(running, code("PROCESS_ABORTED"));
    await assert.rejects(runProcess(node, ["-e", ""], { signal: stop.signal }), code("PROCESS_ABORTED"));
    await assert.rejects(runProcess(node, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 100 }), code("PROCESS_TIMEOUT"));
  });
});

describe("runFfmpeg line callbacks", () => {
  test("onStdoutChunk receives binary stdout from ffmpeg (rawvideo)", async () => {
    let bytes = 0;
    await runFfmpeg(["-f", "lavfi", "-i", "color=red:s=16x8:r=5:d=1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { onStdoutChunk: (c) => void (bytes += c.length) });
    assert.equal(bytes, 16 * 8 * 4 * 5);
  });

  test("onStdoutLine receives the lines ffmpeg prints on stdout", async () => {
    const lines: string[] = [];
    await runFfmpeg(["-version"], { onStderrLine: (l) => lines.push(l), onStdoutLine: (l) => lines.push(`out:${l}`) });
    assert.ok(lines.some((l) => l.startsWith("out:ffmpeg version")), lines.join("|"));
  });
});
