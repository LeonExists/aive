# PLAN — Phase 2: Vision + transcript

Source of truth: SPEC.md (§3.5 vision system, §5.2 vision subagent, §11 settings, §15 Phase 2). Conventions: docs/dev/conventions.md. Status, models and decisions: PROGRESS.md. Phase 1 plan (done): docs/dev/phase1-plan.md.

**Phase 2 (SPEC §15):** Local Whisper with word timestamps, scene detection, contact-sheet grids, text timeline, vision subagent (index / zoom / verify), caching, **silence-filler** plugin.
**Done when:** Claude can describe and cut a video by content ("remove the part where I look at my phone").

## Architecture decisions (orchestrator)

- **Whisper runtime: whisper.cpp** (SPEC §13 open question). Small, bundleable, GPU via Metal/CUDA/Vulkan, no Python. macOS has no prebuilt CLI, so the dev setup downloads a pinned CMake into `.dev/` and builds whisper.cpp from a pinned source tarball with the Apple toolchain already on the machine; Windows/Linux use pinned prebuilt release binaries. Models (ggml) live in `<AIVE_HOME>/models/whisper/`.
- **Plugins, not core:** vision + transcript is the `vision-transcript` plugin and silence/filler cutting is the `silence-filler` plugin (SPEC §2). Core gets only reusable building blocks: the analysis store, contact sheets, tool lookup, edit ops.
- **Plugin SDK:** plugins reach core only through `ctx.aive` (`AiveSdk` in `src/core/plugin-api.ts`) plus `import type`. No runtime imports of core files from plugins, so they work when installed outside the package.
- **`import` hook:** after `aive import` saves a media entry, enabled plugins' `import` hooks run (the spec says the index happens "always, at import"). Resumable, abortable, skippable with `--no-hooks`; a failing hook doesn't undo the import.
- **Analysis store** (`src/core/analysis.ts`): per media under `.aive/vision/<media-id>/<kind>.json` with `{ meta: { fingerprint, params, producer, createdAt }, data }`. A result is reused only while the fingerprint and params match. Times are SOURCE seconds. Shared types in `src/core/types.ts`: `Transcript`, `Shot`, `Silence`, `ContactSheet`.
- **Index = data + images + text:** the CLI produces transcript, shots, contact sheets and a skeleton `timeline.md` (per shot: time range, transcript text, sheet/cell reference, empty description). The **vision subagent** looks at the sheets and writes descriptions back (`aive vision describe`). The main conversation only reads text.
- **Two time spaces, always labelled:** source time (per media) and timeline time (edited result). Every command that prints times says which; `--json` carries both where relevant.
- **Token budget:** image token cost ≈ width·height/750. Every vision command reports the estimated tokens and pages its output so one pass stays within `vision.tokenBudget`.

## Contracts (orchestrator-written, in the repo)

- `src/core/types.ts` — `TranscriptWord`, `TranscriptSegment`, `Transcript`, `Shot`, `Silence`, `ContactSheet`.
- `src/core/plugin-api.ts` — `AiveSdk` (`ctx.aive`), `PluginContext.signal`, `ImportHookMedia`, `AivePlugin.import`.
- `src/core/analysis.ts` — `analysisDir`, `readAnalysis`, `writeAnalysis`, `analysisStatus` (stub, P2-T0).
- `src/engine/tools.ts` — `resolveTool(name)` (stub, P2-T1).
- `src/compositor/sheet.ts` — `renderContactSheets(frames, opts)` (stub, P2-T3).
- `src/core/edit.ts` — edit ops (temporary re-export of the cut plugin's ops; P2-T0 moves the code here).

New core settings (P2-T0 adds them to `CORE_SETTINGS`, SPEC §11): `vision.baseFps` 0.1, `vision.zoomFps` 4 (1–10), `vision.cellWidth` 320, `vision.grid` "4x4", `vision.tokenBudget` 20000, `vision.sceneThreshold` 10 (scdet score 0–100), `transcript.enabled` true, `transcript.model` "base" (tiny, tiny.en, base, base.en, small, small.en, medium, medium.en, large-v3-turbo), `transcript.language` "auto", `transcript.chunkSeconds` 600.

## Tasks

Legend: `[ ]` todo, `[~]` in progress, `[x]` done (reviewed + committed).

### Wave A (parallel)
- [x] **P2-T0 Plugin SDK, import hook, analysis store, edit ops in core** · Sonnet 5.5
  - Out: `src/plugins/sdk.ts` (builds `AiveSdk`), host passes `ctx.aive`/`ctx.signal`; `src/core/analysis.ts`; `src/core/edit.ts` (code moved from `plugins/cut/ops.ts`, cut uses `ctx.aive.edit`); CLI import runs `import` hooks (`--no-hooks`); new core settings; cut plugin ported to the SDK.
  - Done when: a test scans every file under `packages/aive/plugins/` and fails on runtime imports of `../../src`; analysis store tested (fresh/stale/missing, atomic); import hook runs once per media, is skipped by `--no-hooks`, its failure is reported without undoing the import; all existing tests green.
- [x] **P2-T1 Whisper toolchain** · Sonnet 5.5
  - Out: `scripts/fetch-binaries.mjs` (darwin: pinned CMake + whisper.cpp source build with Metal → `.dev/bin/whisper-cli`; win32/linux: pinned prebuilt), `scripts/fetch-models.mjs` (pinned ggml `tiny.en` and `base` into `.dev/aive-home/models/whisper/`), `src/engine/tools.ts`, env.sh `AIVE_WHISPER_CLI`, CI, DEV-FOOTPRINT, dev-clean coverage.
  - Done when: `whisper-cli -m …/ggml-tiny.en.bin -f <wav> -ojf` produces word-level JSON locally; all downloads sha256-verified; CI gets whisper on all three OSes; nothing outside the project.
- [x] **P2-T3 Contact sheets + bitmap font** · Sonnet 4.6
  - Out: `src/compositor/font.ts` (built-in bitmap font, no system fonts), `src/compositor/sheet.ts`, `aive frames --grid` (timeline and `--media`).
  - Done when: sheets are deterministic, labels legible at 320-px cells (checked by looking at the PNG), token estimate reported; tests.
- [x] **P2-T8 Phase 2 fixture** · Sonnet 4.6
  - Out: `scripts/make-fixtures.mjs` adds `talk-3m.mp4` plus `talk-3m.truth.json` (scene boundaries, spoken script with intended pauses and filler words, which scene shows a phone). Speech via the OS's built-in TTS (`say` / Windows SAPI / `espeak-ng` on CI Linux only); pictures drawn with ffmpeg filters.
  - Done when: generated on this Mac; scene changes and pauses are where truth.json says.

### Wave B (after T0, T1)
- [x] **P2-T2 Transcription** (plugin-internal, `plugins/vision-transcript/transcribe.ts`) · Sonnet 5.5
  - Chunked (resumable, overlap-merged), abortable whisper.cpp run → `Transcript` in the analysis store; word timestamps; language detection; progress.
- [x] **P2-T4 Scene detection + frame scan** (`plugins/vision-transcript/scan.ts`) · Sonnet 5.5
  - One low-res decode pass (proxy when present) → shots (`scdet`) + sampled thumbnails kept for sheets; cached.

### Wave C
- [x] **P2-T5 vision-transcript plugin** (split into T5a index/describe/timeline.md and T5b zoom/verify/find/transcript) · Sonnet 5.5
  - Commands `aive vision index|zoom|verify|describe|status|timeline`, `aive transcript [<media>|--timeline] [--range a-b] [--search "…"]`; import hook = index; `timeline.md`; token budget and paging; skill.
- [x] **P2-T6 silence-filler plugin** · Sonnet 5.5
  - `aive silence detect|cut [--min s] [--pad s] [--fillers] [--dry-run] --why`, timeline-aware ripple deletes through `ctx.aive.edit`; skill.

### Wave D
- [x] **P2-T7 Vision subagent + Claude plugin manifest + skills** · Sonnet 5.5
  - `packages/claude-plugin/.claude-plugin/plugin.json`, `agents/vision/vision.md`, updated edit-video skill (index → describe → cut by content → verify).
- [x] **P2-T9 Acceptance e2e + CI** · Sonnet 5.5
  - Pipeline e2e on the fixture (transcript words at the right times, shots at the known cuts, silences found, transcript search → cut → verify frames). Whisper in CI.
- [x] **P2-T10 Content acceptance ("remove the part where I look at my phone")** · Opus 5.5 acting as Claude with the vision subagent, docs only.
- [x] **Phase review** · Opus 5.5 — verdict YES; closing fixes committed · Opus 5.5
