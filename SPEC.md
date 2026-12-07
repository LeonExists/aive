# aive — Specification

> Working name: **aive** (placeholder, to be renamed before launch).
> Status: concept frozen, ready to build. Version of this spec: 1.0 (2026-12-07).
> Audience: the developer (and Claude Code) building aive from scratch.
> Tooling: the building agent has access to the GitHub CLI (`gh`) and can use it to create the repo, issues, pull requests and releases.

---

## 1. Goals

aive is an **AI-first video editor that Claude drives**. Claude does not guess at a video from a filename: it sees the footage (keyframes, contact sheets, rendered frames), reads a word-timestamped transcript, and edits by writing a single JSON project file. A CLI validates and renders that file; a browser preview shows the result live.

**Primary goals**

1. **Claude has full visual and audio context.** Every edit decision can be grounded in what is actually on screen and said at that moment.
2. **A base, not a niche tool.** No target video genre. aive is a thin core plus plugins, so later specialised tools (podcast cutter, tutorial editor, shorts factory, …) are built as plugins on top.
3. **Built from scratch.** No Remotion or similar video frameworks. ffmpeg is used as a tool for decode/encode only; the timeline model and compositor are aive's own.
4. **Claude-native workflow.** Ships a Claude plugin (skills) alongside the tool, so "edit this video" works end to end from a chat.
5. **Clean install, clean uninstall.** Everything lives in one folder; uninstall removes every trace.
6. **Portfolio-worthy and open source.** Readable code, good docs, a launch that shows it off.

**Non-goals for v1**

- Direct manipulation editing in the preview (dragging clips). The preview is view/scrub only.
- Cloud rendering, collaboration, accounts.
- Sandboxing custom visual code (not required; aive runs locally for one user).
- Named styles and a plugin-creator skill (see v2 ideas).

---

## 2. Feature list

### Core (always present, cannot be switched off)

| Area | What it does |
|---|---|
| Project format + validator | One JSON project file is the whole edit. JSON Schema, versioned, with clear error messages Claude can act on. |
| Timeline model | Tracks, clips, elements, keyframes, time ranges. Pure data, no rendering. |
| Engine / compositor | Custom compositor; ffmpeg for decode and encode. GPU encode (NVIDIA NVENC, Apple VideoToolbox, Intel QSV) with CPU fallback. |
| Preview server | Local web server, browser preview with hot reload on project file change. Scrub, play, click timeline to hand Claude a timestamp. Uses low-res proxies. |
| Frame rendering for Claude | Render any timestamp(s) of the edited result to images so Claude can check its own work. |
| Versions | Every edit saved as a version. `aive undo`, `aive history`, linked to `changelog.md`. |
| Settings | One settings file, global + per-project. |
| style.md loader | Loads and merges global and project style. `aive style show`. |
| md file loader | Loads brief, rules, workflow, brand, memory, changelog. |
| Installer / uninstaller | Step-by-step terminal installer with hardware detection; manifest-based uninstall. |
| Plugin API | Loads plugins, checks core version compatibility, exposes hooks. |
| Archive / restore | Shrinks finished projects, restores them later. |

### Plugins (one flat list, each on/off)

Sensible ones pre-ticked in the installer (marked ✓).

| Plugin | Summary | Default |
|---|---|---|
| cut | Trim, split, delete ranges, reorder, rough cut. | ✓ |
| zoom-pan | Punch-ins, Ken Burns, smooth zoom/pan keyframes, follow a region. | ✓ |
| media-elements | Add/move/transform images, clips, music, SFX. | ✓ |
| custom-visuals | HTML/CSS/JS components (charts, lower thirds, small animations). | ✓ |
| vision-transcript | Vision index, zoom-in, verify; local Whisper transcript. | ✓ |
| labeling-library | Labels media (tags, mood, BPM, description) into the media library. | ✓ |
| audio | Auto-ducking, loudness normalisation (e.g. -14 LUFS). | ✓ |
| captions | Captions from the transcript, styled by style.md, burned in or as SRT/VTT. | ✓ |
| style-creator | Build a style.md from example videos. | ✓ |
| review | Structured review pass of an edit against brief, rules and style. | ✓ |
| silence-filler | Detect and cut silences and filler words. | ✓ |
| export-presets | YouTube, Shorts, TikTok, Instagram presets. | ✓ |
| reframe | 16:9 → 9:16 with subject tracking from vision data. | |
| transitions | Cuts, crossfades, wipes, custom transitions. | |
| broll-finder | Suggests B-roll from the media library for transcript moments. | |
| beat-sync | Detect beats and snap cuts to music. | |
| color-match | Match colour between clips / to a reference. | |
| thumbnails | Generate thumbnail candidates from frames + style. | |
| audio-cleanup | Noise reduction, de-reverb, EQ presets. | |

### Output

- MP4 (H.264 default, H.265 optional), AAC audio.
- 1080p and 4K. Aspect presets 16:9 and 9:16 (others via settings).
- Source footage up to **3 hours** per file.
- Windows, macOS, Linux in v1. **Windows is tested first.**

---

## 3. Architecture

```
                 ┌───────────── Claude (Claude Code + aive Claude plugin) ─────────────┐
                 │ skills: edit-video, cut, zoom, captions, style, review, settings …  │
                 └───────┬─────────────────────────────┬──────────────────────┬────────┘
                         │ writes                      │ runs                 │ asks
                         ▼                             ▼                      ▼
                 project.aive.json             aive CLI                vision subagent
                 + aive/*.md, style.md         (validate, render,      (index / zoom / verify,
                         │                      frames, undo …)         contact sheets)
                         │                             │                      │
                         ▼                             ▼                      │
          ┌───────────────────────────── aive core ─────────────────────────────┐
          │ project schema · timeline model · plugin host · settings · styles   │
          │ versions · media library · compositor · ffmpeg engine · Chromium    │
          └───────┬──────────────────────────────┬──────────────────────────────┘
                  │                              │
                  ▼                              ▼
          preview server (browser)        render → MP4 / frames / SRT
```

### 3.1 Stack

- **Language:** TypeScript on Node.js (LTS). Monorepo with two packages (see §3.7).
- **Media:** ffmpeg / ffprobe binaries bundled into the aive folder.
- **Visuals:** headless Chromium (bundled, driven via the Chrome DevTools Protocol, e.g. Playwright or puppeteer-core) for HTML/CSS/JS components.
- **Transcription:** local Whisper (whisper.cpp or faster-whisper, decided in Phase 2) with word-level timestamps; model size chosen at install.
- **Preview frontend:** open question (§13); must be light and hot reloadable.

### 3.2 Project file

One JSON file per project, `project.aive.json`. Claude writes it; the CLI validates it.

```jsonc
{
  "aive": "1.0",                       // schema version, migrations handled by core
  "output": { "width": 1920, "height": 1080, "fps": 30, "preset": "youtube" },
  "media": {
    "m1": { "path": "media/interview.mp4", "proxy": ".aive/proxies/m1.mp4" },
    "m2": { "path": "~library/music/calm-piano.mp3" }
  },
  "tracks": [
    { "id": "v1", "kind": "video", "clips": [
      { "id": "c1", "media": "m1", "in": 12.40, "out": 58.10, "at": 0.00,
        "effects": [ { "plugin": "zoom-pan", "keys": [ { "t": 3.2, "scale": 1.0 }, { "t": 4.0, "scale": 1.3, "focus": [0.6, 0.4] } ] } ] }
    ]},
    { "id": "a1", "kind": "audio", "clips": [ { "id": "c9", "media": "m2", "at": 0, "duck": "auto" } ] },
    { "id": "g1", "kind": "graphics", "items": [
      { "id": "v7", "plugin": "custom-visuals", "component": "bar-chart", "at": 20.0, "dur": 6.0,
        "props": { "title": "Revenue", "values": [3, 5, 8] } } ] }
  ],
  "captions": { "plugin": "captions", "source": "transcript", "style": "style.md#Captions" }
}
```

Rules:
- Times in seconds (float, ms precision). Frame-exact snapping happens at render.
- Plugin-owned fields are namespaced by `plugin` so the validator can delegate to each plugin's schema.
- Validator output is written for Claude: path, problem, suggested fix.
- Schema has a version; the core migrates older files forward.

### 3.3 Engine and compositor

- **Import:** ffprobe metadata; normalise variable frame rate (phone footage) to constant; generate preview proxies (resolution from settings); extract audio for Whisper.
- **Compositor:** custom, frame-based. Decodes needed source frames via ffmpeg pipes, applies transforms (scale, position, rotation, crop, opacity), layers tracks, overlays visual-component frames, then pipes raw frames to the encoder.
- **Audio:** mixed by aive with ffmpeg filters (volume automation, ducking, loudnorm).
- **Encode:** auto-detected GPU encoder with CPU fallback. Long renders are resumable by segment.
- **Determinism:** the same project + same inputs produce the same frames (needed for golden-frame tests and for Claude's verify step).

### 3.4 Preview server

- `aive preview` starts a local server (localhost only) and opens the browser.
- Watches `project.aive.json` and md files; hot reloads on change.
- Plays from proxies. Visual components run live in the page with the same code used for rendering.
- **View/scrub only in v1.** Clicking the timeline (or pressing a key) records the timestamp to `.aive/cursor.json` and prints it, so the user can say "here" and Claude reads exactly which moment they mean (`aive cursor`).
- Shows the current version number and the last changelog entry.

### 3.5 Vision system

A dedicated **vision subagent** handles all looking, so the main conversation stays small. Three tiers:

| Tier | When | What |
|---|---|---|
| **Index** | Always, at import | Scene-change keyframes + one frame every N seconds (base fps) + Whisper word-timestamp transcript → a **text timeline**: per-shot descriptions aligned with the transcript. |
| **Zoom-in** | On demand | Higher fps (2–10) on a given range, for precise cut points, gestures, on-screen text. |
| **Verify** | After edits | Renders the edited result at chosen timestamps or ranges and checks it against intent, brief, rules and style. |

- Frames are packed into **timestamped contact-sheet grids** (each cell labelled with its time) to save tokens.
- All analysis is cached per media file hash; re-import is free.
- Settings: base fps, zoom fps, image resolution, grid size, token budget per pass.
- Output lives in `.aive/vision/<media-id>/` (`timeline.md`, `transcript.json`, contact sheets).

### 3.6 Custom visuals

- A component is a folder: `index.html` + JS/CSS, plus a `component.json` declaring props (with types/defaults) and duration behaviour.
- Rendering: headless Chromium loads the component at output resolution with a **deterministic clock** (time is injected; `requestAnimationFrame`, `Date`, CSS animations and timers are driven by aive), captures each frame (with alpha) and hands it to the compositor.
- The same code runs live in the preview.
- Components read colours, fonts and motion values from style.md (exposed as CSS variables, e.g. `--aive-color-accent`).
- Claude can write new components per project; plugins can ship reusable ones.
- No sandboxing (local, single-user tool).

### 3.7 Repository layout

One repo, two packages, **released together under one version number**.

```
aive/
├─ packages/
│  ├─ aive/                # the tool: CLI, core, built-in plugins
│  │  ├─ src/core/         # schema, timeline, compositor, engine, preview, settings, plugin host
│  │  ├─ src/cli/
│  │  ├─ plugins/          # cut, zoom-pan, captions, … (each self-contained)
│  │  └─ installer/
│  └─ claude-plugin/       # Claude plugin: skills, subagent definitions, commands
│     ├─ skills/
│     └─ agents/vision/
├─ docs/
├─ examples/
└─ SPEC.md
```

### 3.8 Folder layout on disk

```
~/.aive/                      # everything aive installs, nothing global
├─ bin/                       # node, ffmpeg, ffprobe, chromium, whisper
├─ models/whisper/
├─ plugins/                   # installed plugins (built-in + user)
├─ library/                   # global media library + library.json
├─ style.md                   # global style
├─ settings.json              # global settings
└─ manifest.json              # every file/setting install touched

<project>/
├─ project.aive.json
├─ style.md                   # overrides only
├─ aive/                      # brief.md, rules.md, workflow.md, brand.md, memory.md, changelog.md
├─ media/                     # project-specific media
├─ renders/
└─ .aive/                     # proxies, vision cache, versions, temp (regenerable)
```

### 3.9 CLI (indicative)

```
aive new <name>                 aive render [--preset youtube] [--range a-b]
aive import <files…>            aive frames <t1,t2,…|range@fps> [--grid]
aive validate                   aive vision index|zoom|verify …
aive preview                    aive cursor
aive history / aive undo [n]    aive style show [--sources]
aive settings get|set|explain   aive plugins list|enable|disable|add
aive library add|search|label   aive archive [light|standard|minimal] / aive restore
aive doctor                     aive uninstall
```

All commands support `--json` output for Claude.

---

## 4. Plugin system

- A **thin core** and everything else as plugins, in **one flat list** with on/off switches. No categories.
- Users can write their own plugins.

Each plugin is a folder with `aive-plugin.json`:

```jsonc
{
  "name": "zoom-pan",
  "version": "1.0.0",
  "core": "^1.0.0",                 // core version it needs
  "description": "Punch-ins and smooth zoom/pan keyframes",
  "schema": "schema.json",          // its slice of the project format
  "settings": "settings.json",      // its settings with defaults + explanations
  "skills": ["skills/zoom-pan"],    // Claude skills it ships
  "components": ["components/"],    // visual components
  "presets": ["presets/"],
  "hooks": ["import", "validate", "render.frame", "render.audio", "preview"]
}
```

A plugin bundles its own **skills, visual components, presets and settings**. Hooks (initial set): `import`, `analyze`, `validate`, `render.frame`, `render.audio`, `export`, `preview`, `cli` (register subcommands). The core refuses to load a plugin whose `core` range does not match and says why.

Disabled plugins keep their files but register nothing; their skills are hidden from Claude.

---

## 5. Claude plugin and skills

Target: **Claude first** (Claude Code plugin). Codex support is an open question.

### 5.1 Skills

| Skill | Purpose |
|---|---|
| **edit-video** | End-to-end workflow: read brief/rules/workflow/style/memory, index footage, rough cut, check with user, refine (zooms, visuals, music, captions), verify, export. |
| one skill per feature plugin | cut, zoom-pan, media-elements, custom-visuals, captions, audio, reframe, transitions, … shipped by each plugin. |
| **style-creator** | Builds style.md by interview or from example videos (analyses pacing, colours, fonts, caption look). |
| **media-labeler** | Labels media into the library (tags, mood, BPM, description, license note); other skills search it. |
| **review** | Structured review against brief, rules, style; reports issues with timestamps. |
| **settings** | Explains every setting, changes them on request, recommends changes (e.g. proxy quality for slow machines). |
| **archive** | Runs archive levels and restore, explaining what goes and what stays. |
| **setup-aive** (main) | Guides first-time setup, delegating to the sub-skills below, recommending at every step. |
| ↳ install-uninstall | Runs/explains installer and uninstaller. |
| ↳ plugins | Picks plugins with the user, explains each. |
| ↳ style-setup | Creates the global style.md. |
| ↳ md-setup | Creates brief, rules, workflow, brand templates. |

### 5.2 Vision subagent

Defined in the Claude plugin (`agents/vision/`). Main Claude delegates "what's on screen between 1:20 and 1:45?" or "verify the last change"; the subagent calls `aive frames` / `aive vision`, looks at contact sheets and returns text only. Frame rates and budgets come from settings.

### 5.3 Rules every skill follows

- Read `rules.md` first; never break it.
- Follow `workflow.md` (default: **rough cut first**, then stop for a check, then zooms/visuals/music; switchable).
- Log every edit to `changelog.md` with what and why; each edit is a version.
- Write lessons from user feedback to `memory.md`.
- Give a recommendation at every decision point.

---

## 6. style.md format

Plain markdown. **One heading per topic**, values as `Label: value` lines, plus free text for taste. Easy for people to read, precise enough to parse.

```markdown
# Style

## Format
Aspect: 16:9
Resolution: 1080p
Frame rate: 30

## Color
Primary: #111111
Accent: #FF5A1F
Background: #F6F3EE
Text: #111111

## Editing
Pace: fast
Average shot length: 3s
Zoom style: subtle punch-ins on emphasis, max 1.3x
Jump cuts: allowed

## Text
Heading font: Inter Tight, 700
Body font: Inter, 400

## Captions
Style: word-by-word highlight
Position: lower third
Max words per line: 4
Highlight color: Accent

## Custom visuals
Corner radius: 12
Motion: ease-out, 300ms

## Audio
Music level: -20 LUFS under speech
Loudness target: -14 LUFS
SFX: sparse, only on transitions

## Do / Don't
Do: keep the speaker's face in frame during zooms.
Don't: use more than two fonts.

## References
- https://youtube.com/watch?v=…   (pacing)

Free text: Calm but confident. Let jokes breathe for half a second before cutting.
```

- **Global** `~/.aive/style.md` plus **project** `style.md` listing **only overrides**.
- `aive style show` prints the merged result and, with `--sources`, where each value comes from.
- Unknown labels are kept and passed to Claude as free text (no hard failures).
- Values may reference other values (`Highlight color: Accent`).
- Editing mostly happens through chat skills; the file stays human-editable.

---

## 7. Other md files (`<project>/aive/`)

| File | Contents | Who writes |
|---|---|---|
| `brief.md` | Video purpose, audience, goal, target length, must-haves. | User + md-setup skill |
| `rules.md` | Hard rules never broken (e.g. "never cut the disclaimer"). | User |
| `workflow.md` | Steps Claude follows and where it stops to check. Default: rough cut first. | User, defaults provided |
| `brand.md` | Logos, intro/outro, watermark, legal text. | User |
| `memory.md` | What Claude learned from feedback on this project. | Claude |
| `changelog.md` | Each edit: version, what changed, why. | Claude + CLI |

Global defaults for workflow/brand/rules can live in `~/.aive/` and be copied into new projects.

---

## 8. Interface decision

- **CLI + local browser preview.** Claude drives the CLI; the person watches and scrubs in the browser.
- No desktop app, no editing UI in v1.
- Communication from person to Claude about a moment happens via the timeline click → `aive cursor`.

---

## 9. Install and uninstall

### Install

Step-by-step terminal installer ("accept, accept, accept"), on Windows, macOS and Linux.

1. Welcome, what will be installed, target folder (`~/.aive`).
2. **Hardware detection:** OS, CPU, GPU, VRAM, RAM, disk.
3. For each decision, show the **recommendation plus alternatives with pros/cons**, and ask to confirm:
   - Encoder (NVENC / VideoToolbox / QSV / CPU)
   - Whisper model size (tiny … large) vs. speed and VRAM
   - Preview proxy quality
4. Download bundled Node, ffmpeg, Chromium, Whisper + model into `~/.aive/bin` and `~/.aive/models`. Nothing global.
5. Plugin list with sensible ones pre-ticked.
6. Install the Claude plugin.
7. Optional: hand off to the `setup-aive` skill for style.md and md files.
8. Write `manifest.json`: every file, folder, PATH entry and setting touched.
9. `aive doctor` self-check.

### Uninstall

- Reads the manifest; removes everything listed, **including dependencies it installed and the Claude plugin**.
- Mode: step by step (ask per step) or "do all".
- **Asks separately before deleting user projects and renders.**
- Ends with a verification pass that nothing in the manifest remains, and reports it.

---

## 10. Archive

For finished projects. Always shows what will be deleted and how much space is saved, and asks first.

| Level | Removes | Keeps |
|---|---|---|
| **Light** | Proxies, caches, temp renders | Everything else (fully regenerable) |
| **Standard** (recommended) | Light + unused media/takes + vision images; optionally re-encodes sources smaller | Text descriptions, transcript, all used media |
| **Minimal** | Everything except the core | Project file, md files, final export, compressed sources |

- `aive restore` rebuilds what can be rebuilt (proxies, vision index).
- Optional single-file zip of the archived project.

---

## 11. Settings

- Global `~/.aive/settings.json`, project overrides in `.aive/settings.json`. Every setting has a default, a type and a one-line explanation (used by the settings skill).
- Groups (initial): `vision` (base fps, zoom fps, image resolution, grid size, token budget), `preview` (proxy resolution, proxy codec, on/off), `render` (encoder, quality, threads), `transcript` (model, language), `audio` (loudness target, ducking depth), `workflow` (rough-cut-first), `plugins` (enabled list + per-plugin settings).
- `aive settings explain <key>` prints the explanation and current value with source.

---

## 12. Media library

- **Global library** in `~/.aive/library/` plus **project media** in `<project>/media/`.
- `library.json` entries: path, hash, type, duration, tags, mood, BPM, description, license note, labelled-by.
- The media-labeler skill fills it; B-roll finder, music and SFX choices read it.

---

## 13. Open questions

| Question | Notes / current lean |
|---|---|
| **License** | Permissive (MIT / Apache-2.0) vs. copyleft. Check compatibility with bundled ffmpeg build (LGPL vs. GPL builds). |
| **Testing strategy** | Golden-frame tests (render fixed timestamps, compare with tolerance), schema tests, CLI snapshot tests, audio loudness checks. Needs a small fixture media set. |
| **Preview frontend tech** | Vanilla TS + Vite vs. a small framework (Svelte/Preact). Must hot reload and run visual components natively. |
| **Codex support** | Skills are markdown; a Codex adapter might be cheap. Decide after v1. |
| **Final name** | "aive" is a placeholder; needs a free npm name, domain and GitHub org. |
| **Plugin distribution / registry** | Git URLs and local folders first; a registry later? |
| **Whisper runtime** | whisper.cpp (easy to bundle, GPU via Vulkan/Metal/CUDA) vs. faster-whisper (Python). |
| **Fonts** | Bundle a small set of open fonts; how to handle user fonts in visuals across OSes. |
| **Asset licenses** | Should the library warn when music/SFX without a license note goes into an export? |

---

## 14. v2 ideas

- **Plugin creator skill:** Claude scaffolds a new plugin from a description (uncertain, revisit after v1).
- **Named styles:** several styles per user (e.g. "calm" vs. "hype") selectable per project.
- Direct manipulation in the preview (drag, trim).
- Codex / other agent support.

---

## 15. Phased roadmap

Each phase ends with something runnable and demoable.

### Phase 1: Core engine + cut
Monorepo, project schema + validator, timeline model, import (ffprobe, VFR normalise, proxies), compositor v0, ffmpeg render with GPU detection, `aive frames`, versions/undo/history/changelog, settings, plugin host, **cut** plugin, basic preview with hot reload and timeline click. Windows first.
**Done when:** Claude can trim and reorder a 3-hour source into an MP4 via the JSON file and see frames of the result.

### Phase 2: Vision + transcript
Local Whisper with word timestamps, scene detection, contact-sheet grids, text timeline, vision subagent (index / zoom / verify), caching, **silence-filler** plugin.
**Done when:** Claude can describe and cut a video by content ("remove the part where I look at my phone").

### Phase 3: Elements, zoom, audio
**media-elements**, **zoom-pan**, **audio** (ducking, loudness), media library + **labeling-library**, style.md loader + `aive style show`.
**Done when:** a talking-head video gets punch-ins, B-roll images, music ducked under speech, at target loudness.

### Phase 4: Custom visuals + captions
Chromium capture with deterministic clock, component format, live preview of components, **custom-visuals**, **captions** (styled from style.md), **export-presets**, **reframe**.
**Done when:** Claude adds an animated chart and styled captions and exports a 9:16 Short.

### Phase 5: Skills, installer, polish
Full Claude plugin (all skills, setup-aive + sub-skills, settings, archive, review, style-creator), installer + manifest uninstaller on all three OSes, archive/restore, remaining plugins (transitions, beat-sync, color-match, thumbnails, audio-cleanup, broll-finder), docs, test suite.
**Done when:** a new user goes from installer to exported video in one chat session, and uninstall leaves nothing behind.

### Phase 6: Launch
- README with an animated GIF of the workflow.
- Demo video **made with aive**, plus a short teaser for Shorts/TikTok.
- Landing page, screenshots, GitHub topics.
- Launch posts for X, Reddit and Hacker News.
- **Launch text rule:** must not read AI-generated. Short, specific, plain human voice. No hype words, no emoji walls, no AI cliché phrasing ("game-changer", "revolutionize", "dive in", "unleash"). Say what it does and show it.
