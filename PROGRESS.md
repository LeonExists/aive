# PROGRESS

Short log so work can resume after a break. Plan and checklist: PLAN.md.

## Status

Phase 1 in progress. Current wave: 1 (T1 toolchain).

## How to resume

1. `scripts/dev-setup.sh` (first time), then prefix commands with `source scripts/env.sh &&`.
2. Look at PLAN.md for the next unchecked task; per-task models are below.

## Tasks and models

| Task | Worker model | Reviewer model | Result |
|---|---|---|---|
| T1 Toolchain + scaffold | Sonnet 5.5 | Sonnet 5.5 | review PASS, 4 should-fix applied |
| T2 Schema/validator/migrate/project I/O | Sonnet 5.5 (worker-sonnet55) | | in progress |
| T3 Timeline model | Sonnet 5.5 (worker-sonnet55) | | in progress |
| T4 Paths + settings | Sonnet 4.6 (worker-sonnet46) | | in progress |
| T6 ffmpeg engine + import | Sonnet 5.5 (worker-sonnet55) | | in progress |
| T9 Versions/changelog/scaffold | Sonnet 5.5 (worker-sonnet55) | | in progress |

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
