// aive preview client: plain ES module, no build step, no dependencies.
// Plays the edited timeline from the proxies, shows the timeline, records the cursor.
import {
  clampTime, clipAt, clipBox, formatCursor, formatTime, frameAt, mediaColor, nextBoundary, nextClip,
  rulerTicks, srcTimeOf, timeToPercent, trackRows, xToTime, EPS,
} from "./timeline.js";

/** @typedef {import("./timeline.js").ClipInfo} ClipInfo */
/** @typedef {import("./timeline.js").CursorInfo} CursorInfo */
/** @typedef {{path: string, problem: string, fix: string, severity: "error"|"warning", source: string}} Issue */
/**
 * @typedef {Object} State
 * @property {boolean} ok
 * @property {Issue[]} issues
 * @property {{output?: {background?: string}, media: Record<string, {proxy?: string, info?: {fingerprint?: string}}>} | null} project
 * @property {ClipInfo[]} clips
 * @property {number} duration
 * @property {number} fps
 * @property {number} width
 * @property {number} height
 * @property {number | null} version
 * @property {{version: number, what: string, why?: string} | null} lastChange
 * @property {CursorInfo | null} cursor
 */

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Creates an element with a class and plain text (never HTML).
 * @param {string} tag
 * @param {string} [cls]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** @type {State} */
let state = { ok: true, issues: [], project: null, clips: [], duration: 0, fps: 30, width: 0, height: 0, version: null, lastChange: null, cursor: null };
/** Playhead, timeline seconds. */
let t = 0;
let playing = false;
/** The visible clip at the playhead (null in a gap). */
let current = /** @type {ClipInfo | null} */ (null);
/** Timeline time of the next change of picture; when the playhead gets there, `enter` runs again. */
let segEnd = 0;
let lastWall = 0;
let raf = 0;
let dragging = false;

const vids = /** @type {HTMLVideoElement[]} */ ([$("vid0"), $("vid1")]);
/** Index of the video element that is on screen; the other one preloads the next clip. */
let active = 0;
/** Seek target for a video whose metadata is not loaded yet. */
const pending = new WeakMap();
for (const v of vids) {
  v.addEventListener("loadedmetadata", () => {
    const p = pending.get(v);
    if (p !== undefined) {
      v.currentTime = p;
      pending.delete(v);
    }
  });
  v.addEventListener("error", () => toast(`Cannot play media "${v.dataset.media}" in the browser (is the proxy missing or in an unsupported format?).`));
}

// ---------------------------------------------------------------- playback

/**
 * Makes `v` show `media` at source time `src` (loads it first if needed). A running video is only
 * re-seeked when it is more than `slack` seconds off.
 * @param {HTMLVideoElement} v
 * @param {string} media
 * @param {number} src
 * @param {number} [slack]
 */
function prepare(v, media, src, slack = 0.03) {
  if (v.dataset.media !== media) {
    v.dataset.media = media;
    v.dataset.key = mediaKey(media);
    pending.set(v, src);
    v.src = `/media/${encodeURIComponent(media)}`;
    v.load();
  } else if (v.readyState >= 1) {
    if (Math.abs(v.currentTime - src) > slack) v.currentTime = src;
  } else {
    pending.set(v, src);
  }
}

/**
 * Identifies the proxy file of a media id, so a re-import invalidates loaded videos.
 * @param {string} media
 * @returns {string}
 */
function mediaKey(media) {
  const ref = state.project?.media[media];
  return `${ref?.proxy ?? ""}|${ref?.info?.fingerprint ?? ""}`;
}

/** @param {HTMLVideoElement} v */
function play(v) {
  v.play().catch((/** @type {Error} */ err) => {
    if (err.name === "NotAllowedError") pause(); // the browser wants a click first
  });
}

/** Puts `v` on screen (the other video is hidden and paused) and plays it when the timeline plays. */
function activate(/** @type {HTMLVideoElement} */ v) {
  const i = vids.indexOf(v);
  if (i !== active) {
    const old = /** @type {HTMLVideoElement} */ (vids[active]);
    old.pause();
    old.classList.remove("on");
    active = i;
  }
  v.classList.add("on");
  if (playing) play(v);
  else v.pause();
}

/** Preloads the clip that follows the current picture into the hidden video, so the cut is quick. */
function preloadNext() {
  const nx = nextClip(state.clips, lookTime());
  if (!nx) return;
  prepare(/** @type {HTMLVideoElement} */ (vids[1 - active]), nx.media, srcTimeOf(nx, nx.start));
}

/** The time whose picture is shown: the playhead, but never past the last frame (so the end freezes on it). */
const lookTime = () => Math.min(t, Math.max(0, state.duration - 0.5 / state.fps));

/** Shows what belongs to the playhead: picks the clip, loads and seeks the video, or goes black in a gap. */
function enter() {
  const look = lookTime();
  current = clipAt(state.clips, look);
  segEnd = nextBoundary(state.clips, look) ?? Math.max(state.duration, current?.end ?? 0);
  if (!current) {
    for (const v of vids) {
      v.pause();
      v.classList.remove("on");
    }
    preloadNext();
    return;
  }
  const half = 0.5 / state.fps;
  const src = srcTimeOf(current, look);
  // Paused: aim at the middle of the frame, so a frame step shows that frame and not the one before.
  const target = playing ? src : Math.min(src + half, current.srcOut);
  const mine = /** @type {HTMLVideoElement} */ (vids[active]);
  const other = /** @type {HTMLVideoElement} */ (vids[1 - active]);
  const continuing = mine.dataset.media === current.media && playing && !mine.paused && !mine.seeking && Math.abs(mine.currentTime - src) < 0.25;
  const preloaded = other.dataset.media === current.media && other.readyState >= 2 && Math.abs(other.currentTime - target) < 0.05;
  let v = mine;
  if (!continuing) {
    if (preloaded) v = other; // the cut: the next clip is already decoded and positioned
    else if (mine.dataset.media !== current.media) v = other;
    if (!(v === other && preloaded)) prepare(v, current.media, target, playing ? 0.03 : 0.001);
  }
  v.muted = current.muted;
  activate(v);
  preloadNext();
}

/** Moves the playhead to `nt` seconds. */
function seek(nt) {
  t = clampTime(nt, state.duration);
  enter();
  updatePlayhead();
}

function pause() {
  playing = false;
  cancelAnimationFrame(raf);
  for (const v of vids) v.pause();
  $("play").textContent = "Play";
}

function startPlaying() {
  if (!(state.duration > 0)) return;
  if (t >= state.duration - EPS) t = 0;
  playing = true;
  $("play").textContent = "Pause";
  enter();
  lastWall = performance.now();
  raf = requestAnimationFrame(tick);
}

const togglePlay = () => (playing ? pause() : startPlaying());

/** One animation frame while playing: the playhead follows the video clock, or the wall clock in gaps. */
function tick(/** @type {number} */ now) {
  if (!playing) return;
  const dt = (now - lastWall) / 1000;
  lastWall = now;
  const v = /** @type {HTMLVideoElement} */ (vids[active]);
  if (current && v.dataset.media === current.media && v.error === null) {
    if (v.ended) t = segEnd;
    else if (!v.seeking && v.readyState >= 2 && !v.paused) t = current.start + (v.currentTime - current.srcIn);
    // otherwise the video is buffering: hold the playhead
  } else {
    t += dt; // gap, or media that cannot be played: advance on the wall clock
  }
  if (t >= state.duration - EPS) {
    t = state.duration;
    pause();
    enter();
  } else if (t >= segEnd - EPS) {
    enter();
  }
  updatePlayhead();
  if (playing) raf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------- rendering

function updatePlayhead() {
  $("playhead").style.left = `${timeToPercent(t, state.duration)}%`;
  $("time").textContent = `${formatTime(t)} / ${formatTime(state.duration)}  (frame ${frameAt(t, state.fps)})`;
}

function updateCursorMark() {
  const mark = $("cursor-mark");
  mark.hidden = state.cursor === null;
  if (state.cursor) mark.style.left = `${timeToPercent(state.cursor.t, state.duration)}%`;
}

function renderHeader() {
  const warnings = state.issues.filter((i) => i.severity === "warning");
  const project = $("project");
  project.textContent = `${state.width}x${state.height} @ ${state.fps} fps, ${formatTime(state.duration)}${warnings.length ? `, ${warnings.length} warning(s)` : ""}`;
  project.title = warnings.map((w) => `${w.path}: ${w.problem}`).join("\n");
  $("version").textContent = state.version === null ? "no version" : `v${state.version}`;
  const c = state.lastChange;
  $("change").textContent = c ? `v${c.version}: ${c.what}${c.why ? ` — ${c.why}` : ""}` : "";
  const banner = $("banner");
  const errors = state.issues.filter((i) => i.severity === "error");
  banner.hidden = state.ok;
  banner.replaceChildren();
  if (!state.ok) {
    banner.append(el("div", "", "project.aive.json has problems. Showing the last good timeline; it reloads when the file is fixed."));
    const list = el("ul");
    for (const i of errors.slice(0, 3)) list.append(el("li", "", `${i.path}: ${i.problem}. ${i.fix}`));
    if (errors.length > 3) list.append(el("li", "", `... and ${errors.length - 3} more`));
    banner.append(list);
  }
}

function renderStage() {
  const stage = $("stage");
  if (state.width > 0 && state.height > 0) stage.style.aspectRatio = `${state.width} / ${state.height}`;
  stage.style.background = state.project?.output?.background ?? "#000";
}

function renderRuler() {
  const ruler = $("ruler");
  ruler.replaceChildren();
  for (const mark of rulerTicks(state.duration, ruler.getBoundingClientRect().width)) {
    const e = el("div", "tick", mark.label);
    e.style.left = `${mark.percent}%`;
    ruler.append(e);
  }
}

function renderTimeline() {
  const lanes = $("lanes");
  lanes.replaceChildren();
  for (const row of trackRows(state.clips)) {
    const r = el("div", `track ${row.kind}`);
    r.append(el("div", "track-label", row.id));
    const lane = el("div", "lane");
    for (const c of row.clips) {
      const box = clipBox(c, state.duration);
      const d = el("div", c.kind === "audio" || c.hidden ? "clip nopic" : "clip");
      d.style.left = `${box.left}%`;
      d.style.width = `max(${box.width}%, 2px)`;
      d.style.background = mediaColor(c.media);
      d.title = `${c.id} (${c.media})\n${formatTime(c.start)} - ${formatTime(c.end)}\nsource ${formatTime(c.srcIn)} - ${formatTime(c.srcOut)}`;
      d.append(el("span", "clip-id", c.id), el("span", "clip-media", c.media));
      lane.append(d);
    }
    r.append(lane);
    lanes.append(r);
  }
  renderRuler();
}

function renderAll() {
  renderHeader();
  renderStage();
  renderTimeline();
  updateCursorMark();
  updatePlayhead();
}

// ---------------------------------------------------------------- state, cursor, input

let toastTimer = 0;
/** Shows a short message at the bottom. */
function toast(/** @type {string} */ text) {
  const e = $("toast");
  e.textContent = text;
  e.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => e.classList.remove("show"), 5000);
}

let refreshSeq = 0;

/** Reloads the state from the server and re-renders; keeps the playhead where it was. */
async function refresh() {
  const mine = ++refreshSeq;
  /** @type {State} */
  let next;
  try {
    const res = await fetch("/api/state");
    next = /** @type {State} */ (await res.json());
  } catch {
    if (mine !== refreshSeq) return;
    $("banner").hidden = false;
    $("banner").textContent = "Lost the connection to aive preview. Is `aive preview` still running?";
    return;
  }
  if (mine !== refreshSeq) return; // a newer refresh was started: drop this stale answer
  state = next;
  for (const v of vids) {
    if (v.dataset.media && v.dataset.key !== mediaKey(v.dataset.media)) v.dataset.media = ""; // media was re-imported: reload it
  }
  t = clampTime(t, state.duration);
  renderAll();
  enter();
}

/** Records the playhead as the "here" cursor on the server and shows what it points at. */
async function recordCursor() {
  const at = Math.min(Math.round(t * 1000) / 1000, state.duration);
  try {
    const res = await fetch("/api/cursor", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: at }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    state.cursor = body;
    updateCursorMark();
    toast(`Cursor: ${formatCursor(body)}`);
  } catch (err) {
    toast(`Could not record the cursor: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Seeks to the time under a pointer event on the timeline. */
function seekFromEvent(/** @type {PointerEvent} */ e) {
  const rect = $("scrub").getBoundingClientRect();
  seek(xToTime(e.clientX - rect.left, rect.width, state.duration));
}

const scrub = $("scrub");
scrub.addEventListener("pointerdown", (e) => {
  scrub.setPointerCapture(e.pointerId);
  dragging = true;
  seekFromEvent(e);
});
scrub.addEventListener("pointermove", (e) => {
  if (dragging) seekFromEvent(e);
});
scrub.addEventListener("pointerup", (e) => {
  if (!dragging) return;
  dragging = false;
  seekFromEvent(e);
  recordCursor();
});
scrub.addEventListener("pointercancel", () => (dragging = false));
$("play").addEventListener("click", () => {
  togglePlay();
  $("play").blur(); // so a later space key does not click the button a second time
});
new ResizeObserver(renderRuler).observe($("ruler"));

window.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const step = e.shiftKey ? 1 : 1 / state.fps;
  if (e.key === " " && e.target instanceof HTMLButtonElement) return; // the button handles its own space
  if (e.key === " ") togglePlay();
  else if (e.key === "ArrowLeft") seek(t - step);
  else if (e.key === "ArrowRight") seek(t + step);
  else if (e.key === "c" || e.key === "C") recordCursor();
  else return;
  e.preventDefault();
});

// ---------------------------------------------------------------- start, hot reload

await refresh();
let first = true;
const events = new EventSource("/events");
events.addEventListener("reload", refresh);
events.addEventListener("open", () => {
  if (!first) refresh(); // reconnected after the server restarted
  first = false;
});
