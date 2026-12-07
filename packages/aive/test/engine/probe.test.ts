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

test("probe: stream facts for the compositor (start time, stream, SAR, pixel format, alpha, colour matrix)", async () => {
  const { makeCodedVideo } = await import("../helpers/frame-media.ts");
  const plain = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "mp4" }), { fingerprint: "x" });
  assert.deepEqual([plain.startTime, plain.videoStream, plain.sar, plain.pixFmt, plain.hasAlpha, plain.colorMatrix], [0, 0, undefined, "yuv420p", false, "bt601"]);
  const late = await probe(await makeCodedVideo({ fps: "25", frames: 50, container: "mp4", videoDelay: 0.5 }), { fingerprint: "x" });
  assert.ok(late.startTime! >= 0.5 && late.startTime! < 0.6, `video start ${late.startTime}`);
  const sar = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "mp4", sar: "1/2" }), { fingerprint: "x" });
  assert.deepEqual([sar.width, sar.height, sar.sar], [16, 16, "1:2"]);
  const alpha = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "mov", alpha: true }), { fingerprint: "x" });
  assert.deepEqual([alpha.pixFmt, alpha.hasAlpha], ["rgba", true]);
  const ts = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "ts" }), { fingerprint: "x" });
  assert.ok(ts.startTime! > 1, `MPEG-TS starts late: ${ts.startTime}`);
  // the first non-cover video stream is chosen, even when a larger one follows
  const two = await probe(await makeCodedVideo({ fps: "25", frames: 30, container: "mp4", secondStream: true }), { fingerprint: "x" });
  assert.deepEqual([two.videoStream, two.width], [0, 32]);
  // tagged and untagged matrices
  const hd = join(dir, "hd.mp4");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=1280x720:d=0.1", "-c:v", "libx264", "-preset", "ultrafast", "-colorspace", "smpte170m", hd]);
  assert.equal((await probe(hd)).colorMatrix, "bt601");
  const hdUntagged = join(dir, "hd-untagged.mp4");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "color=c=gray:s=1280x720:d=0.1", "-c:v", "libx264", "-preset", "ultrafast", hdUntagged]);
  assert.equal((await probe(hdUntagged)).colorMatrix, "bt709");
  const audio = join(dir, "tone2.m4a");
  await runFfmpeg(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", audio]);
  const a = await probe(audio);
  assert.equal(a.videoStream, undefined);
  assert.equal(typeof a.startTime, "number");
});

test("pixFmtHasAlpha and colorMatrixFor", async () => {
  const { pixFmtHasAlpha, colorMatrixFor } = await import("../../src/engine/probe.ts");
  for (const f of ["yuva420p", "yuva444p12le", "rgba", "bgra", "argb", "abgr", "ya8", "gbrap", "gbrap10le", "rgba64le", "pal8"]) assert.equal(pixFmtHasAlpha(f), true, f);
  for (const f of ["yuv420p", "yuv420p10le", "rgb24", "gray", "nv12", "gbrp", "yuvj420p"]) assert.equal(pixFmtHasAlpha(f), false, f);
  assert.equal(colorMatrixFor("bt709", 480), "bt709");
  assert.equal(colorMatrixFor("smpte170m", 1080), "bt601");
  assert.equal(colorMatrixFor("bt470bg", 1080), "bt601");
  assert.equal(colorMatrixFor("bt2020nc", 2160), "bt2020");
  assert.equal(colorMatrixFor("bt2020c", 2160), "bt2020");
  assert.equal(colorMatrixFor(undefined, 720), "bt709");
  assert.equal(colorMatrixFor("unknown", 576), "bt601");
});

test("probe: durations use the video's own clock; unclean sources are flagged", async () => {
  const { makeCodedVideo } = await import("../helpers/frame-media.ts");
  const { probeStreams } = await import("../../src/engine/probe.ts");
  const clean = await probeStreams(await makeCodedVideo({ fps: "25", frames: 50, container: "mp4" }), { fingerprint: "x" });
  assert.deepEqual(clean.unclean, []);
  assert.equal(clean.info.duration, 2);
  // video-only MKV whose timestamps start at +9 s: the container says 13 s, the video lasts 4 s
  const off = await probeStreams(await makeCodedVideo({ fps: "25", frames: 100, container: "mkv", tsOffset: 9 }), { fingerprint: "x" });
  assert.equal(off.info.startTime, 9);
  assert.equal(off.info.duration, 4);
  assert.ok(off.unclean.some((w) => /video lasts/.test(w)), off.unclean.join("; "));
  // video starting after audio: the video's interval, not the container's end
  const late = await probeStreams(await makeCodedVideo({ fps: "25", frames: 50, container: "mp4", videoDelay: 0.5 }), { fingerprint: "x" });
  assert.ok(Math.abs(late.info.duration - 2) < 1e-6, `duration ${late.info.duration}`);
  assert.deepEqual(late.unclean, []);
  // negative timestamps: no usable start time
  const neg = await probeStreams(await makeCodedVideo({ fps: "25", frames: 100, container: "mkv", tsOffset: -2 }), { fingerprint: "x" });
  assert.ok(neg.info.startTime === undefined || neg.info.startTime < 0, `start ${neg.info.startTime}`);
  assert.ok(neg.unclean.length > 0);
  const ts = await probeStreams(await makeCodedVideo({ fps: "25", frames: 50, container: "ts" }), { fingerprint: "x" });
  assert.deepEqual(ts.unclean, ["container mpegts does not seek exactly"]);
  assert.equal(ts.info.duration, 2);
  const vfr = await probeStreams(await makeCodedVideo({ fps: "25", frames: 50, container: "mp4", vfr: true }), { fingerprint: "x" });
  assert.ok(vfr.unclean.includes("variable frame rate"));
});

test("probe: VP9 with alpha_mode=1 in WebM has alpha", async () => {
  const { makeCodedVideo } = await import("../helpers/frame-media.ts");
  const info = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "webm", vp9: true, alpha: true }), { fingerprint: "x" });
  assert.equal(info.videoCodec, "vp9");
  assert.equal(info.hasAlpha, true);
  const plain = await probe(await makeCodedVideo({ fps: "25", frames: 10, container: "webm", vp9: true }), { fingerprint: "x" });
  assert.equal(plain.hasAlpha, false);
});

test("probe: VFR hidden behind avg = r frame rates is found from the timestamps", async () => {
  const { makeCodedVideo } = await import("../helpers/frame-media.ts");
  const { probeStreams, ptsAreUneven } = await import("../../src/engine/probe.ts");
  const dropped = await probeStreams(await makeCodedVideo({ fps: "30", frames: 60, container: "webm", vp9: true, dropEvery: 4 }), { fingerprint: "x" });
  assert.equal(dropped.info.vfr, true);
  assert.ok(dropped.unclean.includes("variable frame rate"));
  // evenly spaced clocks with rounding are not VFR: 90 kHz 23.976, 1 ms ticks at 29.97, B-frame reordering
  for (const opts of [{ fps: "24000/1001", timescale: 90000, container: "mp4" as const }, { fps: "30000/1001", container: "mkv" as const }, { fps: "30", container: "mp4" as const, bframes: true }]) {
    const r = await probeStreams(await makeCodedVideo({ frames: 60, ...opts }), { fingerprint: "x" });
    assert.equal(r.info.vfr, false, JSON.stringify(opts));
  }
  assert.equal(ptsAreUneven([0, 3753, 7507, 11261, 15015, 18768]), false);
  assert.equal(ptsAreUneven([0, 33, 67, 133, 167, 200, 267, 300, 333, 400]), true);
  assert.equal(ptsAreUneven([0, 40, 80, 120, 160, 400, 440, 480, 520, 560, 600, 640, 680, 720, 760, 800, 840, 880, 920, 960, 1000, 1040, 1080, 1120, 1160, 1200, 1240, 1280, 1320, 1360, 1400, 1440, 1480, 1520, 1560, 1600, 1640, 1680, 1720, 1760, 1800, 1840, 1880, 1920, 1960, 2000, 2040, 2080, 2120, 2160, 2200, 2240, 2280, 2320, 2360, 2400, 2440, 2480, 2520, 2560, 2600]), false, "one outlier is not VFR");
});
