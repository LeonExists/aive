# PROGRESS

Short log so work can resume after a break. Plan and checklist: PLAN.md.

## Status

**Phase 1 complete** (553 unit tests + 3-hour e2e; CI green on Windows/macOS/Linux). **Phase 2: done-when met** (Opus review: YES — Claude found and cleanly cut the phone scene from the docs alone). Closing fixes committed. Waiting for the go-ahead for Phase 3.

## How to resume

1. `scripts/dev-setup.sh` (first time), then prefix commands with `source scripts/env.sh &&`.
2. Look at PLAN.md for the next unchecked task; per-task models are below.

## Tasks and models

### Phase 1

| Task | Worker model | Reviewer model | Result |
|---|---|---|---|
| T1 Toolchain + scaffold | Sonnet 5.5 | Sonnet 5.5 | review PASS, 4 should-fix applied |
| T2 Schema/validator/migrate/project I/O | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL → fixed (JSON line/col, prototype keys, plugin schema drafts), committed |
| T4 Paths + settings | Sonnet 4.6 (worker-sonnet46) | Sonnet 5.5 (reviewer-sonnet55) | FAIL → fixed (Infinity/NaN, file constraints, slimmed 676→373 lines), committed; re-review running |
| T6 ffmpeg engine + import | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes applied, committed |
| T9 Versions/changelog/scaffold | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (index-loss data safety, editor-like undo), committed |
| T13 CI (Windows first) | Sonnet 4.6 (worker-sonnet46) | orchestrator + first CI run | committed |
| T5 Plugin host | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (split into 3 files, import timeout), committed |
| T7 Compositor v0 + frames | Sonnet 5.5 → **Opus 5.5** (escalated after design problems) | Sonnet 5.5 + sol 6.2 ×3 rounds | FAIL, FAIL, FAIL → fixed (frame-exact selection by timestamp, clean-source rule, tolerance), committed |
| T10 cut plugin | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (no-ripple overlap guard, fuzz vs validator), committed |
| T12 Preview server | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL → fixed (cut preload, end frame, cursor rule), committed |
| T11 CLI | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (--project-dir, settings errors, JSON facts), committed |
| T8 Render pipeline | **Opus 5.5** (critical, builds on subtle reader rules) | Sonnet 5.5 PASS + sol 6.2 FAIL | fixed (source-overwrite guard, audio gaps, colour tags, cache keys, fallback, concurrency), committed |
| T14a Fixtures, README, edit-video skill | Sonnet 4.6 (worker-sonnet46) | orchestrator | committed |
| T14b Acceptance e2e (3-hour source) | Sonnet 5.5 (worker-sonnet55) | checked by sol during T8 review | passes: exact frame IDs at every cut, audio follows cuts, committed |
| Phase review | Opus 5.5 (reviewer-opus55) | — | Phase 1 done: YES; 4 friction fixes + should-fixes applied (Sonnet 5.5 code, Sonnet 4.6 docs/CI) |

### Phase 2

| Task | Worker model | Reviewer model | Result |
|---|---|---|---|
| Contracts (SDK, analysis types/store, tools, sheets) | orchestrator (Opus 5.5) | — | written |
| P2-T0 Plugin SDK, import hook, analysis store | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + SDK gaps fixed (process runner, line/binary stdout, source→timeline, deleteRanges, 2nd Ctrl+C), committed |
| P2-T1 Whisper toolchain | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + fixes; Metal writes an OS cache → user chose CPU default + opt-in Metal; committed |
| P2-T3 Contact sheets + bitmap font | Sonnet 4.6 (worker-sonnet46) | Sonnet 5.5 (reviewer-sonnet55) + orchestrator looked at a real sheet | FAIL (zoom labels truncated, unbounded size) → fixed, committed |
| P2-T8 Talk fixture | Sonnet 4.6 (worker-sonnet46) | orchestrator (looked at the frames) | phone scene redrawn, weak cut fixed, committed |
| P2-T2 Transcription | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL (word relocation could scramble order) → fixed, committed |
| P2-T4 Scene detection + frame scan | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + fixes (flash handling, backpressure), committed |
| P2-T6 silence-filler plugin | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) + orchestrator re-check | FAIL (German "er", fillers cut into neighbours) → fixed, committed |
| CI fixes (Linux ffmpeg pins, Windows paths, fixture font) | orchestrator | CI | committed |
| P2-T5a vision index, describe, timeline.md, import hook | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL (audio-only, thumbnail times, merged descriptions) → fixed, committed |
| P2-T5b zoom, verify, find, transcript search | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL (cut left one frame: reader tolerance vs ms project times) → fixed in core, committed |
| P2-T7 Vision subagent + Claude plugin | Sonnet 5.5 (worker-sonnet55) | exercised by P2-T10 | committed; `claude plugin validate` passes |
| P2-T9 Phase 2 acceptance e2e | Sonnet 5.5 (worker-sonnet55) | CI (Windows found 2 voice-dependent issues) | committed |
| P2-T10 + Phase review | Opus 5.5 (reviewer-opus55) | — | Phase 2 done: YES; ~4,100 image tokens for the whole task; closing fixes dispatched |

## How subagents get their model

- Project agent types in `.claude/agents/` pin the exact model IDs from CLAUDE.md: `worker-sonnet55`, `worker-sonnet46`, `scout-haiku55`, `reviewer-sonnet55`, `reviewer-opus55`, `reviewer-sol62`. Always dispatch through these.
- Don't use the Agent tool's bare `haiku` alias: in this environment it maps to `luna-6`, which CLAUDE.md reserves for experiments.
- T1 and its review ran before the project agent types loaded. They used the `sonnet` alias, which is the same Sonnet 5.5 model.

## Decisions not covered by the spec

- **Toolchain:** Node 26 LTS, pinned in `.node-version`, downloaded into `.dev/node`. TypeScript runs natively (Node type stripping), with no build step. Tests use `node:test`. npm workspaces.
- **ffmpeg (dev):** pinned static builds downloaded into `.dev/bin` (macOS arm64: ffmpeg.martin-riedl.de 9.1 release). License choice for distribution (LGPL vs GPL build) stays open (SPEC §13); no LICENSE file added yet.
- **Probed media metadata** is stored in the project file as `media.<id>.info` (read-only by convention) so Claude can see durations.
- **Track order:** video tracks composite in array order, first = bottom.
- **Clip audio:** a clip on a video track also plays its media's audio (unless `muted`), so cuts keep picture and sound together.
- **Undo semantics:** undo twice = back two edits (versions carry `restored`); undo never deletes history; unsaved manual edits are saved before an undo.
- **Import references media in place** by default (3-hour sources are huge); `--copy` copies into `media/`. Media paths: relative inside the project folder, absolute (forward slashes) outside it.
- **VFR normalisation** targets the nominal frame rate when it is standard, else the nearest standard rate to the average; it is a full-resolution software re-encode (slow for long 4K sources).
- **Core version** for plugin compatibility is `CORE_VERSION = "1.0.0"`, separate from the npm package version (0.1.0).
- **Validator** treats a missing `out` with unknown media duration as a warning (run `aive import`), gaps on video tracks as warnings, overlaps as errors.
- **Settings files** are nested JSON; invalid values in a file fail loudly naming file and key; `aive settings set/unset` still work to repair them.
- **CI** (GitHub Actions) is where Windows is tested, since the dev machine is a Mac. Linux has no durable ffmpeg 9.x host: BtbN autobuild tags are pruned after a few weeks, so `fetch-binaries.mjs` lists pinned candidates in order (a recent BtbN 9.1 build, then johnvansickle.com 7.0.2 as the long-lived fallback); refresh the first one now and then. Phase 5's installer will need a durable Linux source.
- **One frame rule:** `frameAt(t, fps)` in timeline.ts (floor) decides which frame a timestamp means for `aive frames`, the preview cursor and the renderer. Clip edges snap to the nearest frame.
- **Preview v1** plays only the topmost video clip with its own audio; audio-only tracks are silent in the preview (music arrives in Phase 3). Plain ES modules, no build, no framework.
- **The project file is trusted input:** media paths may be absolute or `../`; the preview only serves files the project references, and Host/Origin guards block cross-site reads.
- **Frame-exact decoding:** the reader decodes from the keyframe at or before the target and selects frames itself by timestamp (latest frame with pts ≤ target + a timebase-aware tolerance). `aive frames` and the renderer use the same code path, so Claude sees exactly the frames the MP4 contains.
- **Clean sources only:** import normalises "unclean" sources (VFR; unusual containers like MPEG-TS; missing or negative timestamps; duration mismatches) into a clean CFR file in `.aive/normalized/`. Clean H.264/H.265 MP4/MOV/MKV/WebM from cameras and phones is used in place. Alpha sources are normalised losslessly (PNG-in-MOV).
- **Frame rates** are canonical rationals (29.97 → 30000/1001) everywhere: timeline, decoder and encoder.
- **Zoom limit:** a layer's decoding intermediate is capped at 4× the output frame area; beyond that the transform is rejected.
- **Render cache:** segments are content-keyed (pixels, encoder args incl. threads, media identity) under `.aive/render-cache`; video segments are kept, audio PCM parts are deleted after a successful render (the AAC is kept). Nothing evicts video segments yet — archive (Phase 5) will.
- **Encoder fallback** happens only for `render.encoder = auto`; an explicit encoder that fails is an error. A failed hardware encoder is remembered for 7 days.
- **Scope deferred to later phases (by design):** no rotation/crop transforms (Phase 3 with zoom-pan); scalar clip `volume` only, no automation (Phase 3); the `cli`, `validate` and `import` plugin hooks are implemented, `render.frame`/`render.audio`/`analyze`/`export`/`preview` come with the plugins that need them; aspect comes from `output.width/height` (9:16 works, e.g. 1080×1920), `--preset` is ignored with a warning (Phase 4); no `vision`/`transcript`/`audio` settings groups yet; built-in plugins live in the package, user plugins in `AIVE_HOME/plugins`; no AMD AMF/VAAPI encoders; NVENC/QSV untested (no such hardware here or on CI).
- **Windows development** happens through CI for now (dev scripts are bash); CI runs unit tests on Windows/macOS/Linux and the 3-hour e2e on Windows.
- **Housekeeping slip, fixed:** early agents ran npm once without `env.sh` (two logs in `~/.npm/_logs`) and wrote one scratch file to `/tmp`; all three were deleted, and a root `.npmrc` now keeps npm's cache and logs in `.dev/` even without `env.sh`.

## Phase 2 decisions

- **Thermal budget (user request, 2027-01-01):** run one worker at a time; workers run only their own tests, cap ffmpeg/whisper threads, no benchmarks or 3-hour runs unless needed for a done-when.

- **Whisper runtime: whisper.cpp.** Built from a pinned source tarball with a project-local CMake on macOS (Metal); pinned prebuilt binaries on Windows/Linux. Models in `<AIVE_HOME>/models/whisper/`.
- **Whisper on CPU by default (user decision, 2027-01-01):** Metal makes macOS write a shader cache into its per-user system cache folder, which can't be redirected into the project. So `whisper-cli` is built CPU-only (Metal off, CPU flags tuned to the machine it's built on), and a Metal build (`whisper-cli-metal`) is opt-in: `AIVE_WHISPER_METAL=1` at dev setup plus the setting `transcript.gpu` (default false). CPU and GPU give identical transcripts; GPU is only faster. The pre-existing shared cache folder (created 30 Nov / 17 Dec by other Metal apps) was left alone. Benchmark on the 3-min talk fixture (M5 Pro): base 65× realtime CPU (old flags) → 80× CPU tuned for the machine (Accelerate + i8mm/bf16) → 294× Metal; tiny.en 114× CPU; small 30× CPU; word error rate 0–0.8 % for all (clean TTS speech, so it can't separate models). Default stays `base` on CPU (~2¼ min for a 3-hour source). Re-check `small` on real recordings. The CPU build keeps Apple's Accelerate (BLAS): it loads Metal frameworks at startup, but a before/after listing showed the Metal cache untouched and vmmap showed no GPU memory; without Accelerate CPU speed halves (base 80× → ~39×). KleidiAI was 4–8× slower on this Mac, so it's off. More threads help (whisper defaults to 4) — transcription passes `-t` explicitly.
- **Vision and transcript are the `vision-transcript` plugin; silence cutting is `silence-filler`** (SPEC §2 plugin list). Core only gets reusable pieces (analysis store, contact sheets, tool lookup, edit ops) and a plugin SDK (`ctx.aive`).

## Notes for Phase 2+ (from the Phase 1 review, most expensive first)

1. **Per-frame transforms (zoom-pan, reframe):** a layer plan is fixed per span and baked into ffmpeg's crop/scale (`compositor/reader.ts` `readerFilters`, `render/segments.ts` `planSpans`). Keyframed zoom needs `planAt(k)`: decode a capped intermediate per span and crop/resample per frame in a deterministic JS resampler (golden-tested), with keyframes in the cache key. Decide before Phase 3.
2. **Plugin SDK boundary:** `plugins/cut` imports core via `../../src/core/*`; installed/user plugins can't. Expose project read/write, versions, timeline helpers, ffmpeg and logging through `PluginContext` (or one `aive/sdk` entry) and port cut to it.
3. **Frame sources:** `LayerJob` is media-only and `spans()` ignores graphics tracks. Introduce a `FrameSource` union (media | component) with alpha and its own cache identity before Chromium components (Phase 4).
4. **Import as resumable steps** that plugins can extend (`import`/`analyze` hooks: audio extraction, scene detection, vision index keyed by fingerprint).
5. **Audio:** ducking as an explicit gain envelope (segment-cacheable); loudnorm as measure-then-gain in the AAC pass (PCM parts are deleted after mux).
6. **Plugin settings:** `plugins.enabled` is a whole list, so a project-scope disable snapshots it; store per-plugin on/off deltas. Add a plugin-block `migrate` hook keyed on plugin version.
7. **Archive/installer:** tag each `projectPaths` entry as regenerable or kept (one table for archive, restore and the project `.gitignore`); add render-cache eviction (LRU/keep-last-N); Node won't strip types under `node_modules`, so the installer must lay out `src/*.ts` outside it or add a build step.
8. **Validator:** run semantic checks even when some schema errors exist, to save Claude round trips.
- **Vision subagent file:** Claude Code expects `agents/*.md`, so it lives at `packages/claude-plugin/agents/vision.md` (SPEC §3.7 shows `agents/vision/`).
- **Analysis cache scope:** results are keyed by a sampled fingerprint (size + 3×1 MiB) but stored per project and media id, so re-import is free while a second project re-analyses. A fingerprint-keyed shared store is planned (see notes).
- **Project times are millisecond-precise, so the reader's frame-selection tolerance is 0.5 ms on every clock** (found when a cut at 95.033 left one frame).

## Notes for Phase 3+ (from the Phase 2 review, most expensive first)

1. **SDK signatures** are `typeof import(core)`: core signature changes silently break plugins. Write them out explicitly, snapshot-test the SDK surface, and design the `render.frame` / `render.audio` hook contracts before zoom-pan, audio and captions.
2. **Analysis store keyed by fingerprint** (`.aive/analysis/<fp>/` or `AIVE_HOME/cache/analysis/<fp>`) for the library/labelling plugin and archive.
3. **Structured descriptions:** optional `subjects: [{ label, box }]`, `onScreenText`, `tags` (reframe subject tracking, follow-a-region zooms, thumbnails, B-roll finder).
4. **Long single-shot footage:** a 3-hour one-take talk ≈ 70 index sheets ≈ 90k image tokens and a 35–40k-token `vision show`; split long shots into ≤ 60 s text segments, page show/timeline by budget, skip near-identical thumbnails, describe sub-shot ranges.
5. **One shared 16 kHz WAV per media** in the analysis store (silence, transcript, loudness, beats) instead of several decodes at import.
6. **Timeline-time transcript** helper into core/SDK (captions need it).
7. **Audio checks in verify** (clicks/clipped words at cuts) with the audio plugin.
8. **GPU build naming** generic (CUDA/Vulkan on Windows/Linux) for the installer.
9. Error codes: unify `*_BAD_*` → `*_INVALID` and the four `*_ABORTED` codes.
- **VideoToolbox frame loss (seen once in review: 896 of 900 frames):** not reproducible in ~330 encodes, with or without load. Mitigation: a segment whose frame count is wrong is encoded once more before `auto` falls back to CPU; the error records first/last packet times for diagnosis. Note: at the current quality settings VideoToolbox files are ~6× larger than libx264 CRF 18 at similar PSNR, so CPU may be the better default for final exports (revisit in Phase 4 export presets).
