import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "../helpers/media.ts";

/** The dev script is plain ESM without types; this is the part of it the tests use. */
interface FetchUtil {
  ensureDownload(o: { url: string; dest: string; sha256: string; label: string }): Promise<void>;
}
const util = (await import(pathToFileURL(join(import.meta.dirname, "..", "..", "..", "..", "scripts", "fetch-util.mjs")).href)) as FetchUtil;

const BODY = Buffer.from("pretend this is a model file\n".repeat(100));
const GOOD = createHash("sha256").update(BODY).digest("hex");

let server: Server;
let base = "";
let requests = 0;
let dir = "";

before(async () => {
  server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-length": BODY.length });
    res.end(BODY);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = await makeTempDir("aive-fetch-util-");
});
after(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const log = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
  }
};

test("ensureDownload: downloads with a matching hash, reuses the cached file, leaves no .part", async () => {
  const dest = join(dir, "good.bin");
  requests = 0;
  await quiet(() => util.ensureDownload({ url: `${base}/good`, dest, sha256: GOOD, label: "test" }));
  assert.equal(requests, 1);
  assert.deepEqual(await readFile(dest), BODY);
  await quiet(() => util.ensureDownload({ url: `${base}/good`, dest, sha256: GOOD, label: "test" }));
  assert.equal(requests, 1, "a cached file with the right hash is not downloaded again");
  assert.ok(!(await readdir(dir)).some((f) => f.endsWith(".part")));
});

test("ensureDownload: a corrupted cached file is replaced by a fresh download", async () => {
  const dest = join(dir, "corrupt.bin");
  await writeFile(dest, "garbage");
  requests = 0;
  await quiet(() => util.ensureDownload({ url: `${base}/x`, dest, sha256: GOOD, label: "test" }));
  assert.equal(requests, 1);
  assert.deepEqual(await readFile(dest), BODY);
});

test("ensureDownload: hash mismatch throws, deletes the file and leaves no .part", async () => {
  const dest = join(dir, "bad.bin");
  const wrong = "0".repeat(64);
  await assert.rejects(
    quiet(() => util.ensureDownload({ url: `${base}/bad`, dest, sha256: wrong, label: "test" })),
    /sha256 mismatch.*expected 0{64}, got [0-9a-f]{64}/,
  );
  const left = await readdir(dir);
  assert.ok(!left.includes("bad.bin"), "mismatching file is deleted");
  assert.ok(!left.some((f) => f.endsWith(".part")));
});
