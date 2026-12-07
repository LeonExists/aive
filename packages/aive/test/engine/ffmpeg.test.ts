import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, test } from "node:test";
import { AiveError } from "../../src/core/errors.ts";
import { parseProgressSeconds, resolveBinaries, runFfmpeg, runFfprobeJson } from "../../src/engine/ffmpeg.ts";
import { makeTempDir } from "../helpers/media.ts";

const ENV_KEYS = ["AIVE_FFMPEG", "AIVE_FFPROBE", "AIVE_HOME"] as const;
const saved: Record<string, string | undefined> = {};
beforeEach(() => ENV_KEYS.forEach((k) => (saved[k] = process.env[k])));
afterEach(() =>
  ENV_KEYS.forEach((k) => {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }),
);

const exe = (n: string): string => (process.platform === "win32" ? `${n}.exe` : n);

test("resolveBinaries: env beats aive home beats PATH", async () => {
  const home = await makeTempDir("aive-ffmpeg-home-");
  try {
    process.env["AIVE_HOME"] = home;
    delete process.env["AIVE_FFMPEG"];
    delete process.env["AIVE_FFPROBE"];
    assert.deepEqual(resolveBinaries(), { ffmpeg: exe("ffmpeg"), ffprobe: exe("ffprobe") });

    await mkdir(join(home, "bin"));
    await writeFile(join(home, "bin", exe("ffmpeg")), "");
    assert.deepEqual(resolveBinaries(), { ffmpeg: join(home, "bin", exe("ffmpeg")), ffprobe: exe("ffprobe") });

    process.env["AIVE_FFMPEG"] = "/custom/ffmpeg";
    process.env["AIVE_FFPROBE"] = "/custom/ffprobe";
    assert.deepEqual(resolveBinaries(), { ffmpeg: "/custom/ffmpeg", ffprobe: "/custom/ffprobe" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("parseProgressSeconds reads time= fields", () => {
  assert.equal(parseProgressSeconds("frame=  10 fps=0.0 q=-1.0 size=N/A time=01:02:03.50 bitrate=N/A"), 3723.5);
  assert.equal(parseProgressSeconds("no progress here"), undefined);
  assert.equal(parseProgressSeconds("time=N/A"), undefined);
});

test("runFfmpeg reports progress and returns stderr", async () => {
  const seen: number[] = [];
  await runFfmpeg(["-f", "lavfi", "-i", "testsrc=size=160x120:rate=30:duration=2", "-f", "null", "-"], {
    onProgress: (s) => seen.push(s),
  });
  assert.ok(seen.length > 0, "progress callback called");
  assert.ok(Math.max(...seen) > 1.5, `last position near 2 s, got ${Math.max(...seen)}`);
});

test("runFfmpeg failure is FFMPEG_FAILED with the stderr tail", async () => {
  await assert.rejects(
    runFfmpeg(["-i", join("no", "such", "file.mp4"), "-f", "null", "-"]),
    (err: unknown) => {
      assert.ok(err instanceof AiveError);
      assert.equal(err.code, "FFMPEG_FAILED");
      assert.ok(err.hint.length > 0);
      assert.ok(Array.isArray(err.details?.["args"]));
      assert.match(String(err.details?.["stderrTail"]), /No such file/);
      return true;
    },
  );
});

test("runFfmpeg keeps only the last 50 stderr lines", async () => {
  // -loglevel debug prints far more than 50 lines.
  const { stderr } = await runFfmpeg(["-loglevel", "debug", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=10:duration=1", "-f", "null", "-"]);
  assert.ok(stderr.split("\n").length <= 50);
});

test("runFfmpeg can be aborted", async () => {
  const ctl = new AbortController();
  const run = runFfmpeg(["-f", "lavfi", "-i", "testsrc=size=640x480:rate=30:duration=3600", "-f", "null", "-"], { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 300);
  await assert.rejects(run, (err: unknown) => err instanceof AiveError && err.code === "FFMPEG_ABORTED");
});

test("runFfmpeg accepts stdin", async () => {
  const pcm = Buffer.alloc(48000 * 2); // 1 s of silence, s16le mono
  await runFfmpeg(["-f", "s16le", "-ar", "48000", "-ac", "1", "-i", "pipe:0", "-f", "null", "-"], { stdin: Readable.from([pcm]) });
});

test("runFfprobeJson parses output and fails with FFPROBE_FAILED", async () => {
  const json = (await runFfprobeJson(["-f", "lavfi", "-show_streams", "-i", "testsrc=size=64x64:rate=10:duration=1"])) as {
    streams: Array<{ codec_type: string }>;
  };
  assert.equal(json.streams[0]?.codec_type, "video");
  await assert.rejects(runFfprobeJson(["-show_format", join("no", "such.mp4")]), (e: unknown) => e instanceof AiveError && e.code === "FFPROBE_FAILED");
});
