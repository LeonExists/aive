# Development conventions

Rules every contributor (human or agent) follows in this repo. SPEC.md is the source of truth for *what* to build; this file is *how*.

## Keep the machine clean

- Install nothing globally: no Homebrew, no `npm -g`, no `pip install`, no shell-profile, PATH, launch-agent or system-setting changes.
- All tools live in the git-ignored `./.dev/` folder and are fetched by `scripts/dev-setup.sh`.
- **Every shell command that uses node, npm, npx, ffmpeg or ffprobe must start with `source scripts/env.sh &&`** (shell state does not persist between tool calls). `env.sh` puts the project-local Node and ffmpeg first on PATH (for that shell only) and points caches and temp dirs into `./.dev/`.
- Caches, temp files, test media and renders go in `./.dev/cache`, `./.dev/tmp`, `./.dev/fixtures`. Never `/tmp`, never `~/Library`. In code, use `os.tmpdir()` (env.sh sets `TMPDIR`) or an explicit path under `.dev/tmp` in tests.
- `AIVE_HOME` (the dev stand-in for `~/.aive`) is `./.dev/aive-home`. Code must never hard-code `~/.aive`; always go through `aiveHome()` in `packages/aive/src/core/paths.ts`.
- Anything that ends up outside the project folder must be listed in `DEV-FOOTPRINT.md`.

## Language and runtime

- TypeScript on Node 26 (pinned in `.node-version`), run **directly with Node's built-in type stripping**. There is no build step.
  - Only erasable syntax: no `enum`, no `namespace`, no constructor parameter properties, no decorators. Use union types and `as const` objects.
  - Relative imports include the `.ts` extension: `import { x } from "./timeline.ts"`.
  - Use `import type { … }` for type-only imports.
- `npm run typecheck` runs `tsc --noEmit` (strict). It must pass.
- No `any`. Prefer small pure functions. Every exported function/type gets a one-to-three-line TSDoc comment.
- Cross-platform, **Windows first**: use `node:path`, never string-concatenate paths; spawn processes with argument arrays (`spawn(bin, args)`), never through a shell; no POSIX-only tools in code.
- Errors meant for the user/Claude are thrown as `AiveError` (`packages/aive/src/core/errors.ts`) with a `code`, a message, and a `hint` (what to do next).

## Tests (TDD)

- Write the test first where it makes sense, watch it fail, then implement.
- Runner: `node:test` with `node:assert/strict`. No test frameworks.
- Location: `packages/aive/test/<area>/<name>.test.ts`.
- Run one file: `source scripts/env.sh && node --test packages/aive/test/<area>/<name>.test.ts`. Run all: `npm test`.
- Tests that need ffmpeg use tiny generated media (a few seconds, low resolution) created under `.dev/tmp/` via helpers in `packages/aive/test/helpers/`. Clean up after yourself.
- Slow tests (>10 s, e.g. 3-hour fixtures) are named `*.e2e.ts` (not `.test.ts`, so `npm test` skips them) and run with `npm run test:e2e`.

## Writing plugins

- A plugin (`packages/aive/plugins/<name>/`, or one installed under `AIVE_HOME/plugins`) uses core **only through `ctx.aive`** (the `AiveSdk` in `src/core/plugin-api.ts`, frozen): project read/write, versions, timeline helpers (`sourceToTimeline`, `sourceTime`), `edit` ops (`deleteRanges` for many cuts at once), ffmpeg, `process.run` (any program, with line callbacks), `fs.writeAtomic`, frames, `tool`, errors (`ctx.aive.error(...)`), logging and progress. At runtime a plugin imports only `node:` built-ins and files inside its own folder, with literal specifiers (no `createRequire`, absolute paths, `file:` URLs or computed `import()`); `import type { … }` from core is fine. `test/plugins/boundary.test.ts` enforces this.
- Need something core has but the SDK lacks? Add it to `AiveSdk` (additive) and `src/plugins/sdk.ts`, do not import around it.
- Long work (transcription, decoding, scans) honours `ctx.signal` (Ctrl+C): pass it to child processes (`ctx.aive.process.run(..., { signal })`) and check it between steps; make the work resumable. Report progress with `ctx.aive.progress(label, fraction)` and messages with `ctx.aive.log(line)` (stderr, never stdout).
- Binary child output (e.g. `ffmpeg -f rawvideo pipe:1`): pass `onStdoutChunk(buf)` to `ctx.aive.ffmpeg.run` / `ctx.aive.process.run` (raw `Buffer`s; `onStdoutLine` is for text only).
- Need PNG bytes from RGBA pixels? `ctx.aive.frames.encodePng(rgba, width, height)` (deterministic, compressed off the main thread).
- Per-media analysis results (transcripts, shots, silences, …) go through `ctx.aive.analysis` (`readAnalysis` / `readLatestAnalysis` / `writeAnalysis`, keyed by the media fingerprint and the parameters, which must be plain JSON), never into ad-hoc files. Other scratch files go in `await ctx.aive.paths.pluginDir(projectDir, "<name>")`.
- Settings: a plugin reads its own with `ctx.setting("plugins.<name>.<key>")` and core ones (`vision.*`, …) the same way. Another plugin's settings work too, but `ctx.setting("plugins.<other>.<key>")` throws `SETTING_UNKNOWN` when that plugin is disabled or broken, so catch it and fall back.
- Hooks declared in `aive-plugin.json` must match the module's exports exactly (`cli`, `validate`, `import`). An `import` hook gets `{ id, file, reused, projectDir, ref, proxy? }`; a failing one is reported as a warning and never undoes the import.
- Tests build a context with `testContext()` from `packages/aive/test/helpers/plugin-ctx.ts` (real SDK, settings table).

## Working as a subagent

- Touch only the files your task owns (listed in the task). If you need a change in another file, make the smallest possible change and call it out in your report.
- Do not add npm dependencies. If you truly need one, stop and report why.
- Do not commit, push, or run git commands that change state. The orchestrator commits after review.
- Other agents may be working in parallel. If tests or typecheck fail **only** in files outside your task, ignore them and mention it.
- Finish with a short report: files changed, public API (signatures), test results (paste the summary line), open issues or decisions you made that the spec does not cover.
