# Dev footprint

What the development setup (`scripts/dev-setup.sh`) writes, and where. **This project's scripts and code write nothing outside the project folder, apart from the two OS-managed macOS caches listed under "Outside the project folder".**

## Inside the project folder (all git-ignored)

| Path | What | Created by |
|---|---|---|
| `.dev/node/` | Node 26.14.0 (official tarball, sha256-verified), includes npm | `dev-setup.sh` |
| `.dev/bin/` | pinned `ffmpeg` + `ffprobe` + `whisper-cli` (CPU-only) and, only on request, `whisper-cli-metal` (macOS GPU build; `AIVE_WHISPER_METAL=1` or `--with-metal`) (sha256-verified; on Windows/Linux also whisper's DLLs / `.so` files) and the stamps `.installed.json`, `.whisper.json` | `scripts/fetch-binaries.mjs`, `scripts/fetch-whisper.mjs` |
| `.dev/tools/cmake/` | pinned CMake 4.5.2 (~276 MB unpacked), macOS only, used to build whisper.cpp | `scripts/fetch-whisper.mjs` |
| `.dev/build/whisper.cpp-b5907/` | whisper.cpp source tree and build output (~90 MB per build variant), macOS only; wiped and rebuilt when the pin changes | `scripts/fetch-whisper.mjs` |
| `.dev/cache/downloads/` | downloaded archives (Node tarball, ffmpeg zips, CMake, whisper.cpp source or prebuilt archive, checksums) | `dev-setup.sh`, `fetch-*.mjs` |
| `.dev/cache/clang-modules/` | clang module cache of the whisper.cpp build (macOS), created only if needed | `scripts/fetch-whisper.mjs` |
| `.dev/cache/npm/` | npm cache and npm logs | npm, via `npm_config_cache` |
| `.dev/npm-prefix/` | would receive an accidental `npm -g` | `npm_config_prefix` |
| `.dev/config/` | npm user/global config files (`npmrc`, `npmrc-global`), if ever created | `env.sh` (`npm_config_userconfig`, `npm_config_globalconfig`) |
| `.dev/state/` | `XDG_STATE_HOME` (`XDG_CACHE_HOME` is `.dev/cache`) | `env.sh` |
| `.dev/tmp/` | `TMPDIR`: temp files, generated test media (`aive-test-media/`), Node's `node-compile-cache/` | `env.sh`, Node, tests |
| `.dev/fixtures/` | larger test fixtures (e.g. long e2e media) | tests |
| `.dev/aive-home/` | dev stand-in for `~/.aive` (`AIVE_HOME`) | aive, tests |
| `.dev/aive-home/models/whisper/` | pinned ggml whisper models: `tiny.en` (78 MB) and `base` (148 MB) by default; `--models small,base.en,...` adds more (`small` 488 MB) | `scripts/fetch-models.mjs` |
| `node_modules/` | npm dependencies (workspaces) | `npm ci` / `npm install` |

`scripts/env.sh` isolates npm from the user's config: `~/.npmrc` is **not read** while it is sourced. `XDG_CONFIG_HOME` and `XDG_DATA_HOME` are deliberately left alone, so `gh`, `git` and similar keep their normal config. `~/.curlrc` may still be read by `curl` in `dev-setup.sh`.

`scripts/env.sh` only sets environment variables (PATH prefix, npm/XDG/TMPDIR/AIVE_* paths) in the **current shell**. It does not touch shell profiles, and nothing is permanent.

`scripts/dev-clean.sh [-y]` removes `.dev/` and every `node_modules/` folder, and nothing else (that covers the CMake install, the whisper build tree and the models, since they all live under `.dev/`).

## Outside the project folder

Nothing is written there by this project's scripts or code, except small caches that **macOS itself** creates whenever the relevant system tools run (the second only if you opt in to GPU transcription). They are OS-managed, cannot be redirected into the project, and are **not removed by `dev-clean.sh`**:

1. `xcrun_db` (<1 KB) in the per-user temp folder (`$(getconf DARWIN_USER_TEMP_DIR)`). Apple's developer-tool shims in `/usr/bin` (`git`, `clang`, `lipo`, `otool`, ...) keep it; CMake calls `lipo` while building whisper.cpp. The OS cleans that folder itself.
2. **Only if you opt in to the GPU build**: the Metal shader cache in `$(getconf DARWIN_USER_CACHE_DIR)/com.apple.metal/` (about 30 MB, shared by every Metal app of your macOS account, so it usually exists already). Any process that uses Metal makes macOS write it; here that is `whisper-cli-metal`, built only with `AIVE_WHISPER_METAL=1` / `--with-metal` and run only when the `transcript.gpu` setting is on. `MTL_SHADER_CACHE_PATH` does not redirect it. The default CPU `whisper-cli` is built with `-DGGML_METAL=OFF` (it links only libSystem, Accelerate and libc++, no Metal framework) and was verified to leave this cache untouched (recursive listing with sizes and mtimes identical before and after a run). Caveat: Accelerate loads the Metal, MetalPerformanceShaders and AccelerateGPU frameworks at startup; no GPU memory regions were seen in the running process (`vmmap`), but if this ever matters, building with `-DGGML_BLAS=OFF -DGGML_ACCELERATE=OFF` (about 1.5-2x slower) removes all of it.

The whisper.cpp build deliberately avoids CPU feature probing (`-DGGML_NATIVE=OFF`), because the probes crash by design on most Apple chips and macOS would then write crash reports into `~/Library/Logs/DiagnosticReports`.

No other writes: No global installs, no Homebrew, no `npm -g`, no changes to shell profiles, PATH, launch agents or system settings. No `~/.npm`, `~/Library`, or `/tmp` usage by this project's scripts.

## Pre-existing tools used (not installed by this project)

`bash`, `git`, `gh`, `curl`, `shasum`, `awk`, `uname`, `find`, `sed`, `tar` (bsdtar, also used to unzip), `unzip`, `xattr` (macOS, only if a binary is quarantined; acts on project-local files only), and the user's Claude Code.

Claude Code itself keeps its session data in `~/.claude`. That is not created by this project.

## Network

Downloads:
- `https://nodejs.org/dist/v<version>/` — Node tarball and `SHASUMS256.txt`
- `https://ffmpeg.martin-riedl.de/` — ffmpeg and ffprobe release builds (macOS)
- `https://github.com/GyanD/codexffmpeg/releases/` — ffmpeg builds for Windows (used by CI)
- `https://github.com/BtbN/FFmpeg-Builds/releases/` — ffmpeg builds for Linux (used by CI)
- `https://github.com/Kitware/CMake/releases/` — CMake 4.5.2 macOS tarball (macOS only; to build whisper.cpp)
- `https://github.com/ggml-org/whisper.cpp/` — source archive at commit `5eaee0cc` (release `b5907`; macOS) and prebuilt `whisper-cli` release archives `b5907` (Windows, Linux)
- `https://huggingface.co/ggerganov/whisper.cpp/` — ggml whisper models, pinned to commit `5359861c`, sha256-verified (slow; about 2 minutes for the default two)
- npm registry (`npm ci`)

## Fixtures

`.dev/fixtures/` is created by `scripts/make-fixtures.mjs` (`node scripts/make-fixtures.mjs`). It generates `short-20s.mp4` and `long-3h.mp4` using ffmpeg. The directory is git-ignored.

## Root `.npmrc`

A `.npmrc` file at the project root sets `cache=.dev/cache/npm`, `logs-dir=.dev/cache/npm/_logs`, `update-notifier=false`, and `fund=false`. This ensures npm keeps its cache inside the project folder even when `scripts/env.sh` has not been sourced (for example in CI or a fresh shell).
