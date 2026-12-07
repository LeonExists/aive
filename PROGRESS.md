# PROGRESS

Short log so work can resume after a break. Plan and checklist: PLAN.md.

## Status

Phase 1 in progress. Waves 1–3 mostly done. CI green on Windows/macOS/Linux. Running: T7 redo (Opus), T12 fixes, T11 CLI. Next: T8 render, T14 acceptance, phase review.

## How to resume

1. `scripts/dev-setup.sh` (first time), then prefix commands with `source scripts/env.sh &&`.
2. Look at PLAN.md for the next unchecked task; per-task models are below.

## Tasks and models

| Task | Worker model | Reviewer model | Result |
|---|---|---|---|
| T1 Toolchain + scaffold | Sonnet 5.5 | Sonnet 5.5 | review PASS, 4 should-fix applied |
| T2 Schema/validator/migrate/project I/O | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL → fixed (JSON line/col, prototype keys, plugin schema drafts), committed |
| T4 Paths + settings | Sonnet 4.6 (worker-sonnet46) | Sonnet 5.5 (reviewer-sonnet55) | FAIL → fixed (Infinity/NaN, file constraints, slimmed 676→373 lines), committed; re-review running |
| T6 ffmpeg engine + import | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes applied, committed |
| T9 Versions/changelog/scaffold | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (index-loss data safety, editor-like undo), committed |
| T13 CI (Windows first) | Sonnet 4.6 (worker-sonnet46) | orchestrator + first CI run | committed |
| T5 Plugin host | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (split into 3 files, import timeout), committed |
| T7 Compositor v0 + frames | Sonnet 5.5 → **escalated to Opus 5.5** | Sonnet 5.5 + sol 6.2 (second opinion) | both FAIL (frame selection design: random access ≠ sequential, long-frame sources, fps drift, alpha) → redo by Opus in progress |
| T10 cut plugin | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | PASS + should-fixes (no-ripple overlap guard, fuzz vs validator), committed |
| T12 Preview server | Sonnet 5.5 (worker-sonnet55) | Sonnet 5.5 (reviewer-sonnet55) | FAIL (cut preload, end-of-timeline, cursor frame rule) → fixing |
| T11 CLI | Sonnet 5.5 (worker-sonnet55) | | in progress |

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
- **Import references media in place** by default (3-hour sources are huge); `--copy` copies into `media/`. Media paths stored relative with forward slashes.
- **VFR normalisation** targets the nominal frame rate when it is standard, else the nearest standard rate to the average; it is a full-resolution software re-encode (slow for long 4K sources).
- **Core version** for plugin compatibility is `CORE_VERSION = "1.0.0"`, separate from the npm package version (0.1.0).
- **Validator** treats a missing `out` with unknown media duration as a warning (run `aive import`), gaps on video tracks as warnings, overlaps as errors.
- **Settings files** are nested JSON; invalid values in a file fail loudly naming file and key; `aive settings set/unset` still work to repair them.
- **CI** (GitHub Actions) is where Windows is tested, since the dev machine is a Mac. Linux CI uses a BtbN autobuild tag; those assets may be pruned upstream eventually — re-pin if the download 404s.
- **One frame rule:** `frameAt(t, fps)` in timeline.ts (floor) decides which frame a timestamp means for `aive frames`, the preview cursor and the renderer. Clip edges snap to the nearest frame.
- **Preview v1** plays only the topmost video clip with its own audio; audio-only tracks are silent in the preview (music arrives in Phase 3). Plain ES modules, no build, no framework.
- **The project file is trusted input:** media paths may be absolute or `../`; the preview only serves files the project references, and Host/Origin guards block cross-site reads.
- **Frame-exact decoding:** the reader decodes from the keyframe at or before the target and selects frames itself by timestamp (latest frame with pts ≤ target + a timebase-aware tolerance). `aive frames` and the renderer use the same code path, so Claude sees exactly the frames the MP4 contains.
- **Clean sources only:** import normalises "unclean" sources (VFR; unusual containers like MPEG-TS; missing or negative timestamps; duration mismatches) into a clean CFR file in `.aive/normalized/`. Clean H.264/H.265 MP4/MOV/MKV/WebM from cameras and phones is used in place. Alpha sources are normalised losslessly (PNG-in-MOV).
- **Frame rates** are canonical rationals (29.97 → 30000/1001) everywhere: timeline, decoder and encoder.
- **Zoom limit:** a layer's decoding intermediate is capped at 4× the output frame area; beyond that the transform is rejected.
