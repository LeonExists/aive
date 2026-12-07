import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AiveError } from "../../src/core/errors.ts";
import { fingerprint } from "../../src/engine/fingerprint.ts";
import { runFfmpeg } from "../../src/engine/ffmpeg.ts";
import { probe } from "../../src/engine/probe.ts";
import { makeTempDir, makeTestVideo } from "../helpers/media.ts";

let dir: string;
before(async () => {
  dir = await makeTempDir("aive-probe-");
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("probe: CFR video with audio", async () => {
  const file = await makeTestVideo({ seconds: 2, width: 320, height: 240, fps: 30 });
  const info = await probe(file);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(info.width, 320);
  assert.equal(info.height, 240);
  assert.ok(Math.abs((info.fps ?? 0) - 30) < 0.01);
  assert.equal(info.vfr, false);
  assert.equal(info.videoCodec, "h264");
  assert.equal(info.audioCodec, "aac");
  assert.equal(info.sampleRate, 48000);
  assert.equal(info.channels, 1);
  assert.equal(info.rotation, 0);
  assert.ok(Math.abs(info.duration - 2) < 0.2);
  assert.equal(info.fingerprint, await fingerprint(file));
});

test("probe: VFR video is flagged", async () => {
  const info = await probe(await makeTestVideo({ seconds: 3, fps: 30, vfr: true }));
  assert.equal(info.vfr, true);
  assert.ok((info.fps ?? 0) < 29.5, `average fps below nominal, got ${info.fps}`);
});

test("probe: audio-only file", async () => {
  const file = join(dir, "tone.m4a");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", file]);
  const info = await probe(file);
  assert.equal(info.hasVideo, false);
  assert.equal(info.hasAudio, true);
  assert.equal(info.width, undefined);
  assert.equal(info.fps, undefined);
  assert.ok(Math.abs(info.duration - 1) < 0.2);
});

test("probe: display rotation swaps width and height", async () => {
  const src = await makeTestVideo({ seconds: 1, width: 320, height: 240, audio: false });
  const rotated = join(dir, "rot.mp4");
  await runFfmpeg(["-y", "-display_rotation", "90", "-i", src, "-c", "copy", rotated]);
  const info = await probe(rotated);
  assert.equal(info.rotation, 90);
  assert.equal(info.width, 240);
  assert.equal(info.height, 320);
});

test("probe: missing file is MEDIA_NOT_FOUND, text file is MEDIA_UNREADABLE", async () => {
  await assert.rejects(probe(join(dir, "nope.mp4")), (e: unknown) => e instanceof AiveError && e.code === "MEDIA_NOT_FOUND");
  const txt = join(dir, "notes.txt");
  await writeFile(txt, "this is not media\n".repeat(50));
  await assert.rejects(probe(txt), (e: unknown) => e instanceof AiveError && e.code === "MEDIA_UNREADABLE");
});

test("fingerprint: stable, size-prefixed, content-sensitive", async () => {
  const a = join(dir, "a.bin");
  const b = join(dir, "b.bin");
  await writeFile(a, Buffer.alloc(3 * 1024 * 1024 + 5, 1));
  await writeFile(b, Buffer.alloc(3 * 1024 * 1024 + 5, 2));
  const fa = await fingerprint(a);
  assert.match(fa, /^fp1-3145733-[0-9a-f]{16}$/);
  assert.equal(await fingerprint(a), fa);
  assert.notEqual(await fingerprint(b), fa);
  const tiny = join(dir, "tiny.bin");
  await writeFile(tiny, "x");
  assert.match(await fingerprint(tiny), /^fp1-1-[0-9a-f]{16}$/);
  await mkdir(join(dir, "empty"), { recursive: true });
  const empty = join(dir, "empty", "e.bin");
  await writeFile(empty, "");
  assert.match(await fingerprint(empty), /^fp1-0-[0-9a-f]{16}$/);
  await assert.rejects(fingerprint(join(dir, "missing")), (e: unknown) => e instanceof AiveError && e.code === "MEDIA_NOT_FOUND");
});

test("probe: still image is MEDIA_UNSUPPORTED", async () => {
  const png = join(dir, "pic.png");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", png]);
  await assert.rejects(probe(png), (e: unknown) => e instanceof AiveError && e.code === "MEDIA_UNSUPPORTED" && /media-elements/.test(e.hint));
});

test("probe: uses a precomputed fingerprint and skips cover art", async () => {
  const info = await probe(await makeTestVideo({ seconds: 1 }), { fingerprint: "fp1-test" });
  assert.equal(info.fingerprint, "fp1-test");
  const cover = join(dir, "cover.m4a");
  const png = join(dir, "cover.png");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", png]);
  await runFfmpeg(["-y", "-i", png, "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-map", "0", "-map", "1", "-c:v", "mjpeg", "-c:a", "aac", "-disposition:v", "attached_pic", cover]);
  const audioOnly = await probe(cover);
  assert.equal(audioOnly.hasVideo, false);
  assert.equal(audioOnly.hasAudio, true);
});
