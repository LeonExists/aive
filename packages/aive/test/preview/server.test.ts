import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { writeFileAtomic } from "../../src/core/fsutil.ts";
import { projectPaths } from "../../src/core/paths.ts";
import { readProjectRaw, writeProject } from "../../src/core/project.ts";
import { newProject } from "../../src/core/scaffold.ts";
import type { Project } from "../../src/core/types.ts";
import { saveVersion } from "../../src/core/versions.ts";
import { importMedia } from "../../src/engine/import.ts";
import { startPreview } from "../../src/preview/server.ts";
import { makeTempDir, makeTestVideo } from "../helpers/media.ts";

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

let root: string;
let dir: string;
let base: string;
let port: number;
let proxyFile: string;
let proxySize: number;
const logs: string[] = [];
let preview: Awaited<ReturnType<typeof startPreview>>;

/** HTTP request with full control of headers (fetch cannot set `Host`). */
function request(method: string, path: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}
const get = (path: string, headers?: Record<string, string>): Promise<Res> => request("GET", path, headers ? { headers } : {});
const json = (r: Res): Record<string, unknown> => JSON.parse(r.body.toString("utf8")) as Record<string, unknown>;

before(async () => {
  root = await makeTempDir("aive-preview-");
  dir = await newProject(root, "p", { width: 320, height: 240, fps: 30 });
  const video = await makeTestVideo({ seconds: 2, width: 320, height: 240, fps: 30 });
  const empty: Project = (await readProjectRaw(dir)) as Project;
  const { project } = await importMedia(dir, empty, [video], { proxies: true, proxyHeight: 144 });
  const v1 = project.tracks[0]!;
  if (v1.kind !== "video") throw new Error("fixture");
  v1.clips.push({ id: "c1", media: "m1", in: 0, out: 2, at: 0 });
  await writeProject(dir, project);
  await saveVersion(dir, { message: "Add clip c1", why: "fixture", source: "cli" });
  proxyFile = join(dir, project.media["m1"]!.proxy!);
  proxySize = (await stat(proxyFile)).size;
  preview = await startPreview(dir, { log: (l) => logs.push(l) });
  base = preview.url;
  port = Number(new URL(base).port);
});

after(async () => {
  await preview.close();
  await rm(root, { recursive: true, force: true });
});

test("binds to 127.0.0.1 on a free port and serves the client page", async () => {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const r = await get("/");
  assert.equal(r.status, 200);
  assert.match(String(r.headers["content-type"]), /^text\/html/);
  assert.match(r.body.toString("utf8"), /<script type="module" src="\/app\.js">/);
  for (const [p, type] of [["/app.js", "javascript"], ["/timeline.js", "javascript"], ["/style.css", "text/css"]] as const) {
    const s = await get(p);
    assert.equal(s.status, 200, p);
    assert.match(String(s.headers["content-type"]), new RegExp(type));
  }
});

test("only whitelisted client files are served", async () => {
  for (const p of ["/../package.json", "/%2e%2e/package.json", "/package.json", "/client/app.js", "/server.ts", "/..%2fcursor.ts", "/media", "/media/", "/nope"]) {
    assert.equal((await get(p)).status, 404, p);
  }
  assert.equal((await request("DELETE", "/")).status, 405);
});

test("Host header guard (DNS rebinding): foreign hosts get 403", async () => {
  assert.equal((await get("/", { host: "evil.example" })).status, 403);
  assert.equal((await get("/", { host: `evil.example:${port}` })).status, 403);
  assert.equal((await get("/api/state", { host: "127.0.0.1:1" })).status, 403);
  assert.equal((await get("/", { host: `localhost:${port}` })).status, 200);
  assert.equal((await get("/", { host: `127.0.0.1:${port}` })).status, 200);
});

test("/api/state returns clips, project info, version and the last changelog entry", async () => {
  const r = await get("/api/state");
  assert.equal(r.status, 200);
  assert.match(String(r.headers["content-type"]), /application\/json/);
  const s = json(r);
  assert.equal(s["ok"], true);
  assert.equal(s["fps"], 30);
  assert.equal(s["width"], 320);
  assert.equal(s["height"], 240);
  assert.equal(s["duration"], 2);
  assert.equal(s["version"], 2);
  assert.deepEqual(s["lastChange"], { version: 2, what: "Add clip c1", why: "fixture" });
  assert.deepEqual(s["clips"], [{ id: "c1", track: "v1", trackIndex: 0, kind: "video", media: "m1", start: 0, end: 2, srcIn: 0, srcOut: 2, hidden: false, muted: false }]);
  assert.ok(Array.isArray(s["issues"]));
  assert.equal((s["project"] as Project).media["m1"]?.proxy, ".aive/proxies/m1.mp4");
  assert.equal(s["cursor"], null);
});

test("/media/<id> serves the proxy with Range support", async () => {
  const bytes = await readFile(proxyFile);
  const full = await get("/media/m1");
  assert.equal(full.status, 200);
  assert.equal(full.headers["content-type"], "video/mp4");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.equal(Number(full.headers["content-length"]), proxySize);
  assert.ok(full.body.equals(bytes));

  const part = await get("/media/m1", { range: "bytes=0-99" });
  assert.equal(part.status, 206);
  assert.equal(part.headers["content-range"], `bytes 0-99/${proxySize}`);
  assert.equal(part.headers["content-length"], "100");
  assert.ok(part.body.equals(bytes.subarray(0, 100)));

  const open = await get("/media/m1", { range: "bytes=1000-" });
  assert.equal(open.status, 206);
  assert.equal(open.headers["content-range"], `bytes 1000-${proxySize - 1}/${proxySize}`);
  assert.ok(open.body.equals(bytes.subarray(1000)));

  const suffix = await get("/media/m1", { range: "bytes=-50" });
  assert.equal(suffix.status, 206);
  assert.ok(suffix.body.equals(bytes.subarray(proxySize - 50)));

  const clamped = await get("/media/m1", { range: `bytes=${proxySize - 10}-${proxySize + 5000}` });
  assert.equal(clamped.status, 206);
  assert.ok(clamped.body.equals(bytes.subarray(proxySize - 10)));

  const bad = await get("/media/m1", { range: `bytes=${proxySize}-` });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers["content-range"], `bytes */${proxySize}`);
  assert.equal((await get("/media/m1", { range: "bytes=999999999-1000000000" })).status, 416);

  const head = await request("HEAD", "/media/m1");
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(Number(head.headers["content-length"]), proxySize);
});

test("unknown media id is 404", async () => {
  assert.equal((await get("/media/m99")).status, 404);
  assert.equal((await get("/media/__proto__")).status, 404);
  assert.equal((await get("/media/m1/extra")).status, 404);
});

test("POST /api/cursor writes .aive/cursor.json, logs one line and returns the cursor", async () => {
  const ok = await request("POST", "/api/cursor", { headers: { "content-type": "application/json" }, body: JSON.stringify({ t: 1.25 }) });
  assert.equal(ok.status, 200);
  const c = json(ok);
  assert.equal(c["t"], 1.25);
  assert.equal(c["timecode"], "0:01.250");
  assert.equal(c["frame"], 37, "frame 37 = floor(1.25 * 30), the renderer's rule");
  assert.deepEqual(c["clip"], { id: "c1", track: "v1", media: "m1", srcTime: 1.233, srcTimecode: "0:01.233" });
  assert.deepEqual(JSON.parse(await readFile(projectPaths(dir).cursor, "utf8")), c);
  assert.equal(logs.at(-1), "0:01.250 (frame 37) → clip c1 on v1, m1 at 0:01.233");
  assert.deepEqual(json(await get("/api/state"))["cursor"], c);
});

test("POST /api/cursor rejects bad input", async () => {
  const post = (body: string, headers: Record<string, string> = { "content-type": "application/json" }) => request("POST", "/api/cursor", { headers, body });
  assert.equal((await post(JSON.stringify({ t: -1 }))).status, 400);
  assert.equal((await post(JSON.stringify({ t: 2.5 }))).status, 400);
  assert.equal((await post(JSON.stringify({ t: "1" }))).status, 400);
  assert.equal((await post(JSON.stringify({}))).status, 400);
  assert.equal((await post("{nope")).status, 400);
  assert.equal((await post(JSON.stringify({ t: 1 }), { "content-type": "text/plain" })).status, 415);
  assert.equal((await post(JSON.stringify({ t: 1 }), { "content-type": "application/json", origin: "http://evil.com" })).status, 403);
  assert.equal((await post(JSON.stringify({ t: 1 }), { "content-type": "application/json", "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post(JSON.stringify({ t: 1 }), { "content-type": "application/json", "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await post(JSON.stringify({ t: 1 }), { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" })).status, 200);
  assert.equal((await post(JSON.stringify({ t: 2 }))).status, 200, "t = duration is allowed");
});

test("invalid JSON in the project: 200 with ok:false, issue, and the last good clips", async () => {
  const file = projectPaths(dir).file;
  const good = await readFile(file, "utf8");
  await writeFile(file, '{ "aive": "1.0", ');
  try {
    const r = await get("/api/state");
    assert.equal(r.status, 200);
    const s = json(r);
    assert.equal(s["ok"], false);
    const issues = s["issues"] as Array<{ severity: string; problem: string }>;
    assert.equal(issues[0]?.severity, "error");
    assert.match(issues[0]!.problem, /JSON/);
    assert.equal((s["clips"] as unknown[]).length, 1, "last good clips are kept");
    assert.equal(s["duration"], 2);
    assert.equal((await get("/media/m1", { range: "bytes=0-9" })).status, 206, "media still served from the last good project");
  } finally {
    await writeFileAtomic(file, good);
  }
  assert.equal(json(await get("/api/state"))["ok"], true);
});

test("a project that fails validation reports its issues (errors first)", async () => {
  const file = projectPaths(dir).file;
  const good = await readFile(file, "utf8");
  const doc = JSON.parse(good) as Project;
  const t = doc.tracks[0];
  if (t?.kind === "video") t.clips[0]!.media = "m404";
  await writeFileAtomic(file, JSON.stringify(doc));
  try {
    const s = json(await get("/api/state"));
    assert.equal(s["ok"], false);
    const issues = s["issues"] as Array<{ path: string; severity: string }>;
    assert.ok(issues.some((i) => i.path === "tracks[0].clips[0].media"));
    assert.equal(issues[0]?.severity, "error");
  } finally {
    await writeFileAtomic(file, good);
  }
});

/** Opens /events (of the shared server, or of the one on `onPort`) and collects the raw text until `stop()` is called. */
function openEvents(onPort = port): { text(): string; stop(): void; ready: Promise<void> } {
  let text = "";
  let req!: http.ClientRequest;
  const ready = new Promise<void>((resolve, reject) => {
    req = http.get({ host: "127.0.0.1", port: onPort, path: "/events" }, (res) => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers["content-type"]), /text\/event-stream/);
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        text += d;
        if (text.includes(": connected")) resolve();
      });
    });
    req.on("error", (e) => (e as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(e));
  });
  return { text: () => text, stop: () => req.destroy(), ready };
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (cond()) return true;
  return cond();
}

test("/events emits reload after a project write, but not for dot-prefixed temp files", async () => {
  await sleep(400); // let earlier writes (and their debounce) settle
  const ev = openEvents();
  await ev.ready;
  try {
    await writeFile(join(dir, ".project.aive.json.tmp-1-abcd"), "x");
    await writeFile(join(dir, ".style.md.tmp-1-abcd"), "x");
    await sleep(500);
    assert.ok(!ev.text().includes("event: reload"), "no reload for temp files");

    await writeProject(dir, (await readProjectRaw(dir)) as Project);
    assert.ok(await until(() => ev.text().includes("event: reload")), "reload after project write");
    const count = ev.text().split("event: reload").length - 1;
    assert.equal(count, 1, "atomic write (temp file + rename) is debounced into one event");

    await sleep(300);
    await writeFile(join(dir, "aive", "brief.md"), "# Brief\nchanged\n");
    assert.ok(await until(() => ev.text().split("event: reload").length - 1 === 2), "reload after an md change");
  } finally {
    ev.stop();
    await rm(join(dir, ".project.aive.json.tmp-1-abcd"), { force: true });
    await rm(join(dir, ".style.md.tmp-1-abcd"), { force: true });
  }
});

test("the aive/ watcher is armed when the folder appears after start", async () => {
  const dir2 = await newProject(root, "late", { width: 320, height: 240, fps: 30 });
  await rm(join(dir2, "aive"), { recursive: true, force: true });
  const p2 = await startPreview(dir2, { log: () => undefined });
  const ev = openEvents(Number(new URL(p2.url).port));
  await ev.ready;
  try {
    await mkdir(join(dir2, "aive"));
    assert.ok(await until(() => ev.text().includes("event: reload")), "reload when aive/ appears");
    await sleep(400);
    const before = ev.text().split("event: reload").length - 1;
    await writeFile(join(dir2, "aive", "brief.md"), "# Brief\n");
    assert.ok(await until(() => ev.text().split("event: reload").length - 1 > before), "reload for a file in the new aive/");
  } finally {
    ev.stop();
    await p2.close();
  }
});

test("HEAD /events is 405; a bad percent escape in /media/ is 400", async () => {
  assert.equal((await request("HEAD", "/events")).status, 405);
  assert.equal((await get("/media/%E0%A4%A")).status, 400);
});

test("a client that aborts a media download releases the file", async () => {
  await new Promise<void>((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/media/m1" }, (res) => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.on("error", () => undefined);
  });
  await sleep(200);
  const fh = await open(proxyFile, "r+"); // would fail on Windows while a stream still holds the file
  await fh.close();
  assert.equal((await get("/media/m1", { range: "bytes=0-9" })).status, 206, "server still serves");
});

test("startPreview rejects hosts that are not loopback", async () => {
  for (const host of ["0.0.0.0", "192.168.1.5", "example.com", ""]) {
    await assert.rejects(startPreview(dir, { host, log: () => undefined }), (e: unknown) => (e as { code?: string }).code === "PREVIEW_HOST_INVALID", host);
  }
});

test("media with an extension the preview does not serve is 415", async () => {
  const dir3 = await newProject(root, "txt", { width: 320, height: 240, fps: 30 });
  await writeFile(join(dir3, "notes.txt"), "secret");
  const doc = (await readProjectRaw(dir3)) as Project;
  doc.media["m1"] = { path: "notes.txt" };
  const v = doc.tracks[0];
  if (v?.kind === "video") v.clips.push({ id: "c1", media: "m1", in: 0, out: 1, at: 0 });
  await writeProject(dir3, doc);
  const p3 = await startPreview(dir3, { log: () => undefined });
  try {
    const url = new URL("/media/m1", p3.url);
    const status = await new Promise<number>((resolve, reject) => http.get(url, (res) => { res.resume(); resolve(res.statusCode ?? 0); }).on("error", reject));
    assert.equal(status, 415);
  } finally {
    await p3.close();
  }
});

test("close() ends SSE clients and frees the port", async () => {
  const p2 = await startPreview(dir, { log: () => undefined });
  const p2port = Number(new URL(p2.url).port);
  const ev = await new Promise<http.IncomingMessage>((resolve) => http.get({ host: "127.0.0.1", port: p2port, path: "/events" }, resolve));
  const ended = new Promise<void>((resolve) => {
    ev.on("close", () => resolve());
    ev.on("error", () => resolve());
    ev.resume();
  });
  await p2.close();
  await ended;
  await new Promise<void>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(p2port, "127.0.0.1", () => s.close(() => resolve()));
  });
  await p2.close(); // idempotent
});

test("open:true launches the opener without failing the server when it is missing", async () => {
  const lines: string[] = [];
  const saved = process.env["PATH"];
  process.env["PATH"] = "";
  try {
    const p = await startPreview(dir, { open: true, log: (l) => lines.push(l) });
    await sleep(200);
    await p.close();
  } finally {
    if (saved === undefined) delete process.env["PATH"];
    else process.env["PATH"] = saved;
  }
  // On Windows `cmd` may still be found via SystemRoot; elsewhere the opener is missing and is only logged.
  assert.ok(lines.length === 0 || lines.some((l) => /open the browser/i.test(l)));
});
