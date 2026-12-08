# PLAN — Phase 1: Core engine + cut

Source of truth: SPEC.md. Conventions: docs/dev/conventions.md. Status and decisions: PROGRESS.md.

**Phase 1 done when (SPEC §15):** Claude can trim and reorder a 3-hour source into an MP4 via the JSON file and see frames of the result.

## Architecture decisions (orchestrator)

- npm workspaces: `packages/aive` (tool) and `packages/claude-plugin` (skills; mostly empty in Phase 1).
- TypeScript run **natively by Node 26** (type stripping), no build step; `tsc --noEmit` for type checks; tests with `node:test`.
- Deps (installed once in T1): `ajv` (JSON Schema 2020-12), `semver`; dev: `typescript`, `@types/node`, `@types/semver`. Nothing else.
- Shared contracts written by the orchestrator: `src/core/types.ts` (project model), `src/core/errors.ts` (`AiveError`), `src/core/plugin-api.ts` (plugin manifest + hooks).
- Each module exposes a library API; the CLI (T11) is thin glue over it.
- Every command supports `--json`. CLI output for humans is short.

## Module map and interfaces

All paths under `packages/aive/`. Signatures are the contract between tasks; the owner task may add helpers but must not change these without telling the orchestrator.

```ts
// src/core/paths.ts (T4)
aiveHome(): string                                  // $AIVE_HOME or ~/.aive
findProjectDir(start: string): string               // walks up to project.aive.json, throws PROJECT_NOT_FOUND
projectPaths(dir: string): { file, styleMd, mdDir, changelog, media, renders, dot, proxies, normalized, versions, frames, renderCache, cursor, settings, tmp }

// src/core/settings.ts (T4)
interface SettingDef { key: string; type: "string"|"number"|"boolean"|"string[]"; default: unknown; explain: string; enum?: readonly string[]; min?: number; max?: number }
CORE_SETTINGS: readonly SettingDef[]
loadSettings(opts: { projectDir?: string; extraDefs?: readonly SettingDef[] }): Settings
interface Settings { get(key): unknown; resolve(key): { value, source: "default"|"global"|"project", def: SettingDef }; all(): ResolvedSetting[] }
setSetting(key, rawValue: string|unknown, opts: { scope: "global"|"project"; projectDir?: string; extraDefs? }): void
explainSetting(key, opts): { key, explain, type, default, value, source }

// src/core/project.ts (T2)
readProject(dir): Promise<Project>                  // parse + migrate, no validation
writeProject(dir, project): Promise<void>           // 2-space JSON, trailing newline, atomic write
// src/core/schema/project.schema.json, src/core/validate.ts, src/core/migrate.ts (T2)
interface PluginValidator { name: string; schema?: object; validate?(project: Project): Issue[] | Promise<Issue[]> }
validateProject(doc: unknown, opts?: { plugins?: PluginValidator[] }): Promise<{ ok: boolean; errors: Issue[]; warnings: Issue[]; project?: Project }>
migrate(doc: unknown): { doc: unknown; from: string; to: string; applied: string[] }

// src/core/timeline.ts (T3) — pure functions, no I/O
interface ResolvedClip { trackId; trackIndex; kind: "video"|"audio"; clip: Clip; mediaId; start; end; srcIn; srcOut }
clipRange(clip, project): { srcIn; srcOut; start; end }
resolveClips(project): ResolvedClip[]
timelineDuration(project): Seconds
activeAt(project, t): { video: ResolvedClip[] /* bottom→top */; audio: ResolvedClip[] }
frameCount(duration, fps): number; frameTime(index, fps): Seconds; snapToFrame(t, fps): Seconds
sourceTime(rc: ResolvedClip, t): Seconds
// frame-exact API used by compositor/render (clip edges snapped with Math.round(t*fps)):
clipFrames(rc, fps): { first: number; end: number }  // [first, end) output frame indices
activeAtFrame(project, i, fps): { video: ResolvedClip[]; audio: ResolvedClip[] }
sourceTimeAtFrame(rc, i, fps): Seconds              // srcIn + (i - first) / fps
spans(project, fps, range?: { first; end }): Span[] // Span { first; end; video: ResolvedClip[] } maximal frame ranges with a constant active video set
formatTime(t): string ("1:02:03.450"); parseTime("1:02:03.45" | "3723.45"): Seconds; parseRange("a-b")

// src/engine/* (T6)
resolveBinaries(): { ffmpeg; ffprobe }              // AIVE_FFMPEG/AIVE_FFPROBE → $AIVE_HOME/bin → PATH
runFfmpeg(args, opts?: { onProgress?(sec), signal?, stdin? }): Promise<{ stderr }>
probe(path): Promise<MediaInfo>
fingerprint(path): Promise<string>
detectEncoders(opts?): Promise<EncoderInfo[]>       // tested with a 1-frame encode, cached in $AIVE_HOME/cache
pickEncoder(pref: "auto"|"nvenc"|"videotoolbox"|"qsv"|"cpu", codec: "h264"|"h265"): Promise<EncoderInfo>
encoderArgs(enc, quality: "high"|"medium"|"draft"): string[]
importMedia(projectDir, project, files, opts: { proxies: boolean; proxyHeight: number; copy?: boolean; onProgress? }): Promise<{ project: Project; imported: ImportedMedia[] }>
  // assigns ids (m1, m2 …), probes, VFR→CFR into .aive/normalized, proxy into .aive/proxies; dedups by fingerprint; returns a new project (caller writes it)

// src/compositor/* (T7)
openVideoReader(src: { path; start; frames; fps; box: { width; height }; fit }): AsyncIterable<Buffer> (RGBA)
readFrameAt(src…): Promise<Buffer>
composite(layers: Layer[], out: { width; height; background }): Buffer   // RGBA, opacity + offset blit, fast path for one opaque full-frame layer
encodePng(rgba, width, height): Buffer
renderFrames(projectDir, project, times: Seconds[], opts: { outDir?; width? }): Promise<{ t; path }[]>

// src/render/* (T8)
renderProject(projectDir, project, opts: { range?: [a, b]; out?; encoder?; codec?; quality?; onProgress? }): Promise<{ output; duration; frames; encoder; segments: { total; reused } }>

// src/core/versions.ts, changelog.ts, scaffold.ts (T9)
saveVersion(dir, opts: { message; why?; source: "cli"|"auto" }): Promise<Version | null>   // null when unchanged
listVersions(dir): Promise<Version[]>; currentVersion(dir): Promise<Version | null>
undo(dir, steps = 1): Promise<Version>              // restores older content, records it as a new version
appendChangelog(dir, entry: { version; what; why? }): Promise<void>; lastChangelogEntry(dir)
newProject(parentDir, name, opts?: { width; height; fps }): Promise<string>

// src/plugins/host.ts (T5)
loadPlugins(opts?: { builtinDir?; userDir?; enabled?: readonly string[]; coreVersion?; projectDir?; reservedCommands? }): Promise<PluginHost>
  // reads plugins.enabled itself (core settings, no extraDefs); afterwards load full settings with
  // loadSettings({ projectDir, extraDefs: host.settingDefs() })
interface PluginHost { plugins: PluginStatus[]; get(name); validators(): PluginValidator[]; commands(): CliCommand[]; settingDefs(): SettingDef[]; skills(); context(): PluginContext }
enablePlugin(name, { scope, projectDir? }); disablePlugin(name, …); addPlugin(sourceDir)

// src/preview/* (T12)
startPreview(projectDir, opts: { port?; open?: boolean }): Promise<{ url; close() }>
readCursor(projectDir): Promise<Cursor | null>
```

## Tasks

Legend: `[ ]` todo, `[~]` in progress, `[x]` done (reviewed + committed). Models per CLAUDE.md, recorded in PROGRESS.md.

### Wave 1
- [x] **T1 Toolchain + monorepo scaffold** · Sonnet 5.5
  - Out: `.node-version`, `scripts/{dev-setup,dev-clean}.sh`, `scripts/env.sh`, `scripts/fetch-binaries.mjs`, `.gitignore`, `DEV-FOOTPRINT.md`, root `package.json` (workspaces, scripts), `tsconfig.json`, `packages/aive/package.json` (+ `bin`), `packages/claude-plugin/package.json`, `packages/aive/test/helpers/media.ts` (tiny test-media generator).
  - Done when: fresh clone → `scripts/dev-setup.sh` installs Node + ffmpeg/ffprobe into `.dev/` and runs `npm ci`; `source scripts/env.sh && npm test && npm run typecheck` pass; nothing is written outside the project (npm cache, temp); `scripts/dev-clean.sh` removes it all.

### Wave 2 (parallel)
- [x] **T2 Schema, validator, migrations, project I/O** · Sonnet 5.5 · deps T1
  - Out: `src/core/{project,validate,migrate}.ts`, `src/core/schema/project.schema.json`, tests.
  - Done when: valid example from SPEC §3.2 passes; each error class (schema, unknown media ref, `out<=in`, out beyond media duration, overlapping clips on a track, duplicate ids, unknown plugin, plugin-schema error) gives an Issue with path/problem/fix; tests pass.
- [x] **T3 Timeline model** · Sonnet 5.5 · deps T1
  - Out: `src/core/timeline.ts`, tests. Done when: all functions above unit-tested incl. edge cases (gaps, layering, frame snapping, half-open ranges).
- [x] **T4 Paths + settings** · Sonnet 4.6 · deps T1
  - Out: `src/core/{paths,settings}.ts`, tests. Done when: default/global/project precedence, type coercion from strings, explain with source, unknown key error with hint, plugin `extraDefs` all tested.
- [x] **T6 ffmpeg engine + import** · Sonnet 5.5 · deps T1
  - Out: `src/engine/{ffmpeg,probe,fingerprint,encoders,import}.ts`, tests. Done when: probe of generated media; VFR detected and normalised to CFR; proxy generated at configured height; VideoToolbox detected on this Mac with CPU fallback; tests pass.
- [x] **T9 Versions, changelog, project scaffold** · Sonnet 5.5 · deps T1
  - Out: `src/core/{versions,changelog,scaffold}.ts`, tests. Done when: save (dedup unchanged), list, undo (non-destructive), changelog append/read, `newProject` creates SPEC §3.8 layout; tests pass.

### Wave 3
- [x] **T5 Plugin host** · Sonnet 5.5 · deps T2, T4
  - Out: `src/plugins/host.ts`, tests with fixture plugins. Done when: discovery (built-in + user dir), core semver check with a clear reason, enable/disable via `plugins.enabled`, disabled plugins register nothing, plugin schema + settings loaded.
- [x] **T7 Compositor v0 + frame rendering** · Sonnet 5.5 (+ sol 6.2 second opinion) · deps T3, T6
  - Out: `src/compositor/{reader,composite,png,frames}.ts`, tests. Done when: frame at time t matches source frame at mapped source time; layering/opacity/offset/fit tested on synthetic buffers; PNGs deterministic (same bytes twice).
- [x] **T13 CI, Windows first** · Sonnet 4.6 · deps T1
  - Out: `.github/workflows/ci.yml`, Windows/Linux entries in `scripts/fetch-binaries.mjs`. Done when: workflow runs typecheck + tests on windows-latest, macos-latest, ubuntu-latest.

### Wave 4 (parallel)
- [x] **T8 Render pipeline** · Sonnet 5.5 (+ sol 6.2 second opinion) · deps T7
  - Out: `src/render/{render,segments,audio}.ts`, tests. Done when: trimmed + reordered render has correct duration (±1 frame) and content; audio follows cuts; resumable (second run reuses segments); `--range` works; GPU encoder used when available.
- [x] **T10 cut plugin** · Sonnet 5.5 · deps T3, T5, T9
  - Out: `plugins/cut/{aive-plugin.json,schema.json,settings.json,index.ts,ops.ts}`, `plugins/cut/skills/cut/SKILL.md`, tests. Done when: trim, split, delete range (ripple), move/reorder, rough cut, pack are pure + tested; CLI subcommands save a version and changelog entry.
- [x] **T12 Preview server** · Sonnet 5.5 · deps T3, T9
  - Out: `src/preview/{server,cursor}.ts`, `src/preview/client/{index.html,app.js,style.css}`, tests. Done when: serves client + project API + media with Range; SSE reload on project/md change; timeline click writes `.aive/cursor.json`; shows version + last changelog entry.

### Wave 5
- [x] **T11 CLI** · Sonnet 5.5 · deps all above
  - Out: `src/cli/{main,args,output}.ts`, `src/cli/commands/*.ts`, `bin/aive.mjs`, tests. Commands: new, import, validate, save, history, undo, render, frames, preview, cursor, settings get|set|explain|list, plugins list|enable|disable, doctor, help; plugin commands. All with `--json`.

### Wave 6
- [x] **T14 Acceptance: 3-hour source end to end** · Sonnet 5.5 · deps T11
  - Out: `scripts/make-fixtures.mjs` (3-hour test source in `.dev/fixtures`), `packages/aive/test/e2e/phase1.e2e.test.ts`, README quickstart, `packages/claude-plugin/skills/edit-video/SKILL.md` (Phase 1 subset). Done when: the Phase 1 "done when" passes on this Mac.
- [~] **Phase review** · Opus 5.5 (spec compliance) + sol 6.2 (compositor/renderer second opinion)
