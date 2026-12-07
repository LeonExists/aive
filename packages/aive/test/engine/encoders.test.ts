import assert from "node:assert/strict";
import { copyFile, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { AiveError } from "../../src/core/errors.ts";
import { detectEncoders, encoderArgs, pickEncoder } from "../../src/engine/encoders.ts";
import type { EncoderInfo } from "../../src/engine/encoders.ts";
import { resolveBinaries } from "../../src/engine/ffmpeg.ts";
import { makeTempDir } from "../helpers/media.ts";

let home: string;
let savedHome: string | undefined;
beforeEach(async () => {
  savedHome = process.env["AIVE_HOME"];
  home = await makeTempDir("aive-enc-home-");
  process.env["AIVE_HOME"] = home;
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env["AIVE_HOME"];
  else process.env["AIVE_HOME"] = savedHome;
  await rm(home, { recursive: true, force: true });
});

const enc = (kind: EncoderInfo["kind"], codec: EncoderInfo["codec"], name: string): EncoderInfo => ({ kind, codec, name, hardware: kind !== "cpu" });

test("detectEncoders always has cpu encoders and caches the result", async () => {
  const list = await detectEncoders();
  assert.ok(list.some((e) => e.kind === "cpu" && e.codec === "h264" && e.name === "libx264"));
  assert.ok(list.some((e) => e.kind === "cpu" && e.codec === "h265" && e.name === "libx265"));
  const cached = JSON.parse(await readFile(join(home, "cache", "encoders.json"), "utf8")) as { encoders: EncoderInfo[] };
  assert.deepEqual(cached.encoders, list);
  assert.deepEqual(await detectEncoders(), list); // served from cache
  assert.deepEqual(await detectEncoders({ refresh: true }), list);
});

test("detectEncoders finds a working VideoToolbox on macOS", { skip: process.platform !== "darwin" }, async () => {
  const list = await detectEncoders();
  assert.ok(list.some((e) => e.kind === "videotoolbox" && e.codec === "h264" && e.hardware));
});

test("pickEncoder auto returns a usable encoder; cpu is always selectable", async () => {
  const auto = await pickEncoder("auto", "h264");
  assert.equal(auto.codec, "h264");
  if (process.platform === "darwin") assert.equal(auto.kind, "videotoolbox");
  assert.equal((await pickEncoder("cpu", "h265")).name, "libx265");
});

test("pickEncoder explicit unavailable kind throws ENCODER_UNAVAILABLE with a hint", async () => {
  const unavailable = process.platform === "darwin" ? "nvenc" : "videotoolbox";
  await assert.rejects(pickEncoder(unavailable, "h264"), (e: unknown) => {
    assert.ok(e instanceof AiveError);
    assert.equal(e.code, "ENCODER_UNAVAILABLE");
    assert.match(e.hint, /aive settings set render\.encoder auto/);
    assert.match(e.hint, /cpu/);
    return true;
  });
});

test("encoderArgs per kind and quality", () => {
  assert.deepEqual(encoderArgs(enc("cpu", "h264", "libx264"), "high"), ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "medium", "-crf", "18"]);
  assert.deepEqual(encoderArgs(enc("cpu", "h264", "libx264"), "draft"), ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "26"]);
  assert.deepEqual(encoderArgs(enc("cpu", "h265", "libx265"), "medium"), ["-c:v", "libx265", "-pix_fmt", "yuv420p", "-preset", "fast", "-crf", "24", "-tag:v", "hvc1"]);
  assert.deepEqual(encoderArgs(enc("videotoolbox", "h264", "h264_videotoolbox"), "high"), ["-c:v", "h264_videotoolbox", "-pix_fmt", "yuv420p", "-q:v", "70"]);
  assert.deepEqual(encoderArgs(enc("videotoolbox", "h265", "hevc_videotoolbox"), "draft"), ["-c:v", "hevc_videotoolbox", "-pix_fmt", "yuv420p", "-q:v", "45", "-tag:v", "hvc1"]);
  assert.deepEqual(encoderArgs(enc("nvenc", "h264", "h264_nvenc"), "medium"), ["-c:v", "h264_nvenc", "-pix_fmt", "yuv420p", "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0"]);
  assert.deepEqual(encoderArgs(enc("nvenc", "h265", "hevc_nvenc"), "high"), ["-c:v", "hevc_nvenc", "-pix_fmt", "yuv420p", "-preset", "p5", "-rc", "vbr", "-cq", "19", "-b:v", "0", "-tag:v", "hvc1"]);
  assert.deepEqual(encoderArgs(enc("qsv", "h265", "hevc_qsv"), "draft"), ["-c:v", "hevc_qsv", "-pix_fmt", "yuv420p", "-global_quality", "28", "-tag:v", "hvc1"]);
  for (const kind of ["cpu", "videotoolbox", "nvenc", "qsv"] as const) {
    assert.ok(encoderArgs(enc(kind, "h264", "x"), "high").includes("yuv420p"));
  }
});

test("pickEncoder auto falls back to cpu when no hardware encoder works (injected detection)", async () => {
  const cpuOnly = async (): Promise<EncoderInfo[]> => [enc("cpu", "h264", "libx264"), enc("cpu", "h265", "libx265")];
  assert.equal((await pickEncoder("auto", "h264", cpuOnly)).kind, "cpu");
  const withHw = async (): Promise<EncoderInfo[]> => [
    enc("nvenc", "h264", "h264_nvenc"), enc("qsv", "h264", "h264_qsv"), enc("videotoolbox", "h264", "h264_videotoolbox"), ...(await cpuOnly()),
  ];
  const picked = await pickEncoder("auto", "h264", withHw);
  assert.equal(picked.kind, process.platform === "darwin" ? "videotoolbox" : "nvenc");
});

test("pickEncoder cpu throws ENCODER_UNAVAILABLE when the build has no CPU encoder", async () => {
  const none = async (): Promise<EncoderInfo[]> => [];
  await assert.rejects(pickEncoder("cpu", "h264", none), (e: unknown) => e instanceof AiveError && e.code === "ENCODER_UNAVAILABLE");
  await assert.rejects(pickEncoder("auto", "h264", none), (e: unknown) => e instanceof AiveError && e.code === "ENCODER_UNAVAILABLE");
});

interface CacheFile {
  key: string;
  detectedAt: number;
  encoders: EncoderInfo[];
}

test("encoder cache: honoured while fresh, redone after 7 days or when the binary changes", { skip: !/[\\/]/.test(resolveBinaries().ffmpeg) && "needs ffmpeg given by path (AIVE_FFMPEG)" }, async () => {
  const cacheFile = join(home, "cache", "encoders.json");
  const readCache = async (): Promise<CacheFile> => JSON.parse(await readFile(cacheFile, "utf8")) as CacheFile;
  const real = await detectEncoders();
  assert.ok(real.length > 0);
  const fake = [enc("cpu", "h264", "libx264")];

  // fresh cache with tampered content is served as is
  const c = await readCache();
  assert.equal(typeof c.detectedAt, "number");
  await writeFile(cacheFile, JSON.stringify({ ...c, encoders: fake }));
  assert.deepEqual(await detectEncoders(), fake);

  // older than 7 days: detected again
  await writeFile(cacheFile, JSON.stringify({ ...c, encoders: fake, detectedAt: Date.now() - 8 * 24 * 3600 * 1000 }));
  assert.deepEqual(await detectEncoders(), real);

  // binary changed (mtime): detected again
  const copy = join(home, process.platform === "win32" ? "ffmpeg-copy.exe" : "ffmpeg-copy");
  await copyFile(resolveBinaries().ffmpeg, copy);
  const saved = process.env["AIVE_FFMPEG"];
  try {
    process.env["AIVE_FFMPEG"] = copy;
    const first = await detectEncoders({ refresh: true });
    const key1 = (await readCache()).key;
    await writeFile(cacheFile, JSON.stringify({ ...(await readCache()), encoders: fake }));
    assert.deepEqual(await detectEncoders(), fake);
    const later = new Date(Date.now() + 60_000);
    await utimes(copy, later, later);
    assert.deepEqual(await detectEncoders(), first);
    assert.notEqual((await readCache()).key, key1);
  } finally {
    if (saved === undefined) delete process.env["AIVE_FFMPEG"];
    else process.env["AIVE_FFMPEG"] = saved;
  }
});
