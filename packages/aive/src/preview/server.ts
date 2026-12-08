/**
 * `aive preview` server (SPEC.md §3.4): a local-only HTTP server that serves the small browser
 * client, the project state, the proxies (with HTTP Range) and a Server-Sent-Events stream that
 * tells the page to reload when the project or an md file changes.
 *
 * Security: binds to a loopback address only (other `host` options are rejected), rejects foreign
 * Host headers (DNS rebinding) and cross-origin / cross-site requests (so another web page cannot
 * read or write through it), and serves only a fixed whitelist of client files plus the media of the
 * project, and only files with a known media extension.
 *
 * The project file is trusted: media paths in it may be absolute or contain `..` (ffmpeg reads them
 * the same way), so `/media/<id>` serves whatever file the project references, never a path taken
 * from the request.
 */
import { spawn } from "node:child_process";
import { createReadStream, watch as fsWatch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import { extname, join } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { AiveError } from "../core/errors.ts";
import { lastChangelogEntry } from "../core/changelog.ts";
import { resolveMediaPath } from "../core/media-path.ts";
import { projectPaths } from "../core/paths.ts";
import { readProjectRaw } from "../core/project.ts";
import { resolveClips, timelineDuration } from "../core/timeline.ts";
import type { Issue, Project } from "../core/types.ts";
import { validateProject, type PluginValidator } from "../core/validate.ts";
import { currentVersion } from "../core/versions.ts";
import { formatCursor, readCursor, writeCursor } from "./cursor.ts";

/** Options of {@link startPreview}. */
export interface PreviewOptions {
  /** TCP port; 0 (default) picks a free one. */
  port?: number;
  /** Loopback interface to bind: `127.0.0.1` (default), `localhost` or `::1`. Anything else is rejected. */
  host?: string;
  /** Open the default browser on the page. Failure to do so is only logged. */
  open?: boolean;
  /** Enabled plugins, passed to the validator. */
  plugins?: PluginValidator[];
  /** Installed plugins that are switched off (for the validator's hint). */
  disabledPlugins?: string[];
  /** Receives log lines (recorded cursors, problems). Default `console.log`. */
  log?: (line: string) => void;
}

/** A running preview server. */
export interface PreviewHandle {
  /** `http://127.0.0.1:<port>/` */
  url: string;
  /** Stops watchers, ends SSE streams and frees the port. Safe to call twice. */
  close(): Promise<void>;
}

/** One clip as sent to the client (timeline fields of {@link resolveClips}). */
interface ClipDto {
  id: string;
  track: string;
  trackIndex: number;
  kind: "video" | "audio";
  media: string;
  start: number;
  end: number;
  srcIn: number;
  srcOut: number;
  hidden: boolean;
  /** No audio: track or clip muted, or the media has no audio. */
  muted: boolean;
}

/** The last project that passed validation, with what the client needs from it. */
interface GoodProject {
  project: Project;
  clips: ClipDto[];
  duration: number;
}

/** Result of reading and validating the project file (cached per file stamp). */
interface Loaded {
  stamp: string;
  ok: boolean;
  issues: Issue[];
}

const CLIENT_DIR = fileURLToPath(new URL("./client/", import.meta.url));
/** The only files served from the client folder: URL path -> [file, content type]. */
const CLIENT_FILES: Readonly<Record<string, readonly [string, string]>> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/timeline.js": ["timeline.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac",
};
const CSP = "default-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];
const MAX_ISSUES = 20;
const DEBOUNCE_MS = 150;
const KEEPALIVE_MS = 15_000;
const MAX_BODY = 4096;

// ---------------------------------------------------------------- ranges

/**
 * Parses an HTTP `Range` header for a file of `size` bytes. Returns the inclusive byte range,
 * "unsatisfiable" (answer 416), or null when the header must be ignored (unsupported or malformed:
 * answer 200 with the whole file, as RFC 9110 says).
 */
function parseRange(header: string, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // multiple ranges and garbage are ignored
  const [, a = "", b = ""] = m;
  if (a === "") {
    const n = Number(b); // suffix: the last n bytes
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return end < start ? null : { start, end };
}

// ---------------------------------------------------------------- helpers

const errorIssue = (problem: string, fix: string): Issue => ({ path: "project.aive.json", problem, fix, severity: "error", source: "core" });

/** Sends a JSON body. */
function sendJson(res: http.ServerResponse, status: number, body: unknown, head = false): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  res.end(head ? undefined : text);
}

const sendError = (res: http.ServerResponse, status: number, error: string, hint?: string): void => sendJson(res, status, hint === undefined ? { error } : { error, hint });

/** Reads a small request body as text; null when it is larger than `MAX_BODY`. */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Opens `url` in the default browser without a shell. Failure is logged, never thrown. */
function openBrowser(url: string, log: (line: string) => void): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] as const
    : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] as const
    : ["xdg-open", [url]] as const;
  try {
    const child = spawn(cmd, args, { stdio: "ignore", windowsHide: true });
    child.on("error", (err) => log(`Could not open the browser (${err.message}). Open ${url} yourself.`));
    child.unref();
  } catch (err) {
    log(`Could not open the browser (${err instanceof Error ? err.message : String(err)}). Open ${url} yourself.`);
  }
}

// ---------------------------------------------------------------- server

/**
 * Starts the preview server for the project in `projectDir` and resolves once it listens.
 * @throws AiveError PREVIEW_PORT_IN_USE (or PREVIEW_START_FAILED) when it cannot listen.
 */
export async function startPreview(projectDir: string, opts: PreviewOptions = {}): Promise<PreviewHandle> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const host = opts.host ?? "127.0.0.1";
  if (!LOOPBACK_HOSTS.includes(host)) {
    throw new AiveError("PREVIEW_HOST_INVALID", `The preview only listens on the local machine, not on "${host}".`, "Use 127.0.0.1 (the default), localhost or ::1.");
  }
  const plugins = opts.plugins ?? [];
  const disabledPlugins = opts.disabledPlugins ?? [];
  const paths = projectPaths(projectDir);
  let allowedHosts = new Set<string>();

  // --- project state: validated once per file version, last good project kept
  let good: GoodProject | null = null;
  let loaded: Loaded | null = null;

  async function load(): Promise<Loaded> {
    const st = await stat(paths.file).catch(() => null);
    const stamp = st === null ? "missing" : `${st.mtimeMs}:${st.size}:${st.ino}`;
    if (loaded !== null && loaded.stamp === stamp) return loaded;
    let issues: Issue[] = [];
    let ok = false;
    try {
      const result = await validateProject(await readProjectRaw(projectDir), { plugins, disabledPlugins });
      issues = [...result.errors, ...result.warnings];
      if (result.ok && result.project !== undefined) {
        const project = result.project;
        const clips = resolveClips(project).map((rc): ClipDto => ({
          id: rc.clip.id, track: rc.trackId, trackIndex: rc.trackIndex, kind: rc.kind, media: rc.mediaId,
          start: rc.start, end: rc.end, srcIn: rc.srcIn, srcOut: rc.srcOut, hidden: rc.hidden, muted: rc.muted,
        }));
        good = { project, clips, duration: timelineDuration(project) };
        ok = true;
      }
    } catch (err) {
      issues = err instanceof AiveError ? [errorIssue(err.message, err.hint)] : [errorIssue(err instanceof Error ? err.message : String(err), "Check project.aive.json.")];
    }
    loaded = { stamp, ok, issues };
    return loaded;
  }

  async function state(): Promise<Record<string, unknown>> {
    const { ok, issues } = await load();
    const [version, last, cursor] = await Promise.all([
      currentVersion(projectDir).catch(() => null),
      lastChangelogEntry(projectDir).catch(() => null),
      readCursor(projectDir),
    ]);
    const sorted = [...issues.filter((i) => i.severity === "error"), ...issues.filter((i) => i.severity !== "error")].slice(0, MAX_ISSUES);
    const out = good?.project.output;
    return {
      ok,
      issues: sorted,
      project: good?.project ?? null,
      clips: good?.clips ?? [],
      duration: good?.duration ?? 0,
      fps: out?.fps ?? 30,
      width: out?.width ?? 0,
      height: out?.height ?? 0,
      version: version?.n ?? null,
      lastChange: last === null ? null : { version: last.version, what: last.what, ...(last.why === undefined ? {} : { why: last.why }) },
      cursor,
    };
  }

  // --- SSE + file watching
  const clients = new Set<http.ServerResponse>();
  const watchers = new Map<string, FSWatcher>();
  const retries = new Set<NodeJS.Timeout>();
  let closed = false;
  let debounce: NodeJS.Timeout | undefined;
  const broadcast = (text: string): void => {
    for (const c of clients) c.write(text);
  };
  const scheduleReload = (): void => {
    clearTimeout(debounce);
    debounce = setTimeout(() => broadcast("event: reload\ndata: {}\n\n"), DEBOUNCE_MS);
  };
  /**
   * Watches a folder (not recursive); dot-prefixed names (atomic-write temp files) never count.
   * Replaces an existing watcher of the same folder. A missing folder is skipped quietly (it is
   * armed again when it appears); a watcher that fails is re-armed after a second.
   */
  const arm = (dir: string, relevant: (lowerName: string) => boolean): void => {
    watchers.get(dir)?.close();
    watchers.delete(dir);
    if (closed) return;
    const retryLater = (): void => {
      const timer = setTimeout(() => {
        retries.delete(timer);
        arm(dir, relevant);
      }, 1000);
      retries.add(timer);
    };
    try {
      const w = fsWatch(dir, (_event, name) => {
        const n = name === null || name === undefined ? null : String(name);
        if (n !== null && (n.startsWith(".") || !relevant(n.toLowerCase()))) return;
        if (n !== null && dir === paths.dir && n.toLowerCase() === "aive") arm(paths.mdDir, isMd); // appeared, was replaced or removed
        scheduleReload();
      });
      w.on("error", (err) => {
        log(`Watching ${dir} failed: ${err.message}`);
        w.close();
        if (watchers.get(dir) === w) watchers.delete(dir);
        retryLater();
      });
      watchers.set(dir, w);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`Cannot watch ${dir} for changes: ${err instanceof Error ? err.message : String(err)}`);
      if (dir === paths.dir) retryLater();
    }
  };
  const isMd = (n: string): boolean => n.endsWith(".md");
  arm(paths.dir, (n) => n === "project.aive.json" || n === "style.md" || n === "aive");
  arm(paths.mdDir, isMd);
  const keepalive = setInterval(() => broadcast(": keepalive\n\n"), KEEPALIVE_MS);

  // --- request handling
  async function serveClient(res: http.ServerResponse, entry: readonly [string, string], head: boolean): Promise<void> {
    const body = await readFile(join(CLIENT_DIR, entry[0]));
    res.writeHead(200, { "Content-Type": entry[1], "Content-Length": body.length, "Cache-Control": "no-store", "Content-Security-Policy": CSP });
    res.end(head ? undefined : body);
  }

  async function serveMedia(req: http.IncomingMessage, res: http.ServerResponse, id: string): Promise<void> {
    await load();
    const ref = good !== null && Object.hasOwn(good.project.media, id) ? good.project.media[id] : undefined;
    if (ref === undefined) return sendError(res, 404, `Unknown media "${id}".`, "Use a media id from the project.");
    let file: string;
    try {
      file = resolveMediaPath(projectDir, ref, "proxy");
    } catch (err) {
      if (err instanceof AiveError) return sendError(res, 404, err.message, err.hint);
      throw err;
    }
    const type = MEDIA_TYPES[extname(file).toLowerCase()];
    if (type === undefined) return sendError(res, 415, `"${id}" is not a media file the preview serves (${extname(file) || "no extension"}).`, "Only video and audio files are served.");
    const st = await stat(file).catch(() => null);
    if (st === null) return sendError(res, 404, `Media file of "${id}" disappeared.`);
    const size = st.size;
    const head = { "Accept-Ranges": "bytes", "Content-Type": type, "Cache-Control": "no-store" };
    const range = req.headers.range === undefined ? null : parseRange(req.headers.range, size);
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...head, "Content-Range": `bytes */${size}`, "Content-Length": 0 });
      res.end();
      return;
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    const length = size === 0 ? 0 : end - start + 1;
    res.writeHead(range === null ? 200 : 206, {
      ...head,
      "Content-Length": length,
      ...(range === null ? {} : { "Content-Range": `bytes ${start}-${end}/${size}` }),
    });
    if (req.method === "HEAD" || length === 0) {
      res.end();
      return;
    }
    pipeline(createReadStream(file, { start, end }), res, () => undefined); // destroys the stream if the client goes away
  }

  async function postCursor(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return sendError(res, 415, "Send the cursor as application/json.", 'Body: {"t": <seconds>}.');
    }
    const text = await readBody(req);
    let t: unknown;
    try {
      t = text === null ? undefined : (JSON.parse(text) as { t?: unknown }).t;
    } catch {
      return sendError(res, 400, "The body is not valid JSON.", 'Body: {"t": <seconds>}.');
    }
    await load();
    if (good === null) return sendError(res, 409, "The project has no valid timeline yet.", "Fix the problems shown in the preview first.");
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || t > good.duration) {
      return sendError(res, 400, `"t" must be a number of seconds between 0 and ${good.duration}.`, 'Body: {"t": <seconds>}.');
    }
    const cursor = await writeCursor(projectDir, good.project, t);
    log(formatCursor(cursor));
    sendJson(res, 200, cursor);
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader("X-Content-Type-Options", "nosniff");
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    if (!allowedHosts.has(String(req.headers.host)) || (origin !== undefined && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) || (site !== undefined && site !== "same-origin" && site !== "none")) {
      return sendError(res, 403, "Forbidden.", "The preview only answers requests from its own page on localhost.");
    }
    const method = req.method ?? "GET";
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    const head = method === "HEAD";
    if (pathname === "/api/cursor") {
      return method === "POST" ? postCursor(req, res) : sendError(res, 405, "Use POST.");
    }
    if (method !== "GET" && !head) return sendError(res, 405, "Use GET.");
    const client = Object.hasOwn(CLIENT_FILES, pathname) ? CLIENT_FILES[pathname] : undefined;
    if (client !== undefined) return serveClient(res, client, head);
    if (pathname === "/api/state") return sendJson(res, 200, await state(), head);
    const media = /^\/media\/([^/]+)$/.exec(pathname);
    if (media !== null) {
      let id: string;
      try {
        id = decodeURIComponent(media[1]!);
      } catch {
        return sendError(res, 400, "The media id is not valid.", "Use a media id from the project.");
      }
      return serveMedia(req, res, id);
    }
    if (pathname === "/events") {
      if (head) return sendError(res, 405, "Use GET.");
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write("retry: 1000\n: connected\n\n");
      clients.add(res);
      res.on("close", () => clients.delete(res));
      return;
    }
    sendError(res, 404, "Not found.");
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      log(`Preview error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendError(res, 500, "Internal error.");
      else res.destroy();
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port ?? 0, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    closed = true;
    clearInterval(keepalive);
    for (const t of retries) clearTimeout(t);
    for (const w of watchers.values()) w.close();
    const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
    throw new AiveError(
      inUse ? "PREVIEW_PORT_IN_USE" : "PREVIEW_START_FAILED",
      inUse ? `Port ${opts.port} is already in use.` : `Cannot start the preview server: ${err instanceof Error ? err.message : String(err)}`,
      inUse ? "Pick another port (the `preview.port` setting) or use 0 for any free port." : "Check the host and port settings.",
    );
  }

  const port = (server.address() as { port: number }).port;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const url = `http://${host === "::1" ? "[::1]" : host}:${port}/`;
  if (opts.open === true) openBrowser(url, log);

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      clearInterval(keepalive);
      clearTimeout(debounce);
      closed = true;
      for (const t of retries) clearTimeout(t);
      for (const w of watchers.values()) w.close();
      for (const c of clients) c.end();
      clients.clear();
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closing;
  };
  return { url, close };
}
