import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { AiveError } from "../../src/core/errors.ts";
import { makeTempDir, makeTestVideo } from "./media.ts";

const execFileAsync = promisify(execFile);

interface StreamInfo {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  r_frame_rate: string;
  avg_frame_rate: string;
}

async function probe(file: string): Promise<{ streams: StreamInfo[]; duration: number }> {
  const { stdout } = await execFileAsync(process.env["AIVE_FFPROBE"] ?? "ffprobe", [
    "-v", "error", "-print_format", "json", "-show_streams", "-show_format", file,
  ]);
  const json = JSON.parse(stdout) as { streams: StreamInfo[]; format: { duration: string } };
  return { streams: json.streams, duration: Number(json.format.duration) };
}

function ratio(r: string): number {
  const [n, d] = r.split("/").map(Number);
  return (n ?? 0) / (d || 1);
}

test("makeTestVideo produces an H.264/AAC mp4 and caches by parameters", async () => {
  const file = await makeTestVideo({ seconds: 2, width: 160, height: 120, fps: 24 });
  assert.ok((await stat(file)).size > 0);
  const info = await probe(file);
  const video = info.streams.find((s) => s.codec_type === "video");
  const audio = info.streams.find((s) => s.codec_type === "audio");
  assert.equal(video?.codec_name, "h264");
  assert.equal(video?.width, 160);
  assert.equal(video?.height, 120);
  assert.equal(audio?.codec_name, "aac");
  assert.ok(Math.abs(info.duration - 2) < 0.2, `duration ${info.duration}`);
  assert.equal(await makeTestVideo({ seconds: 2, width: 160, height: 120, fps: 24 }), file);
});

test("makeTestVideo without audio has no audio stream", async () => {
  const info = await probe(await makeTestVideo({ seconds: 1, audio: false }));
  assert.equal(info.streams.some((s) => s.codec_type === "audio"), false);
});

test("makeTestVideo vfr produces a genuinely variable-frame-rate file", async () => {
  const cfr = (await probe(await makeTestVideo({ seconds: 3, fps: 30 }))).streams.find((s) => s.codec_type === "video");
  const vfr = (await probe(await makeTestVideo({ seconds: 3, fps: 30, vfr: true }))).streams.find((s) => s.codec_type === "video");
  assert.ok(cfr && vfr);
  assert.ok(Math.abs(ratio(cfr.r_frame_rate) - ratio(cfr.avg_frame_rate)) < 0.01, "cfr file: rates equal");
  assert.ok(Math.abs(ratio(vfr.r_frame_rate) - ratio(vfr.avg_frame_rate)) > 0.5, `vfr file: ${vfr.r_frame_rate} vs ${vfr.avg_frame_rate}`);
});

test("makeTempDir creates a directory under the temp root", async () => {
  const dir = await makeTempDir("aive-test-");
  try {
    assert.ok((await stat(dir)).isDirectory());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native TypeScript imports work (errors.ts)", () => {
  const err = new AiveError("TEST", "message", "hint");
  assert.equal(err.code, "TEST");
  assert.ok(err instanceof Error);
});
