# Dev footprint

What the development setup (`scripts/dev-setup.sh`) writes, and where. **Nothing is written outside the project folder.**

## Inside the project folder (all git-ignored)

| Path | What | Created by |
|---|---|---|
| `.dev/node/` | Node 26.14.0 (official tarball, sha256-verified), includes npm | `dev-setup.sh` |
| `.dev/bin/` | pinned `ffmpeg` + `ffprobe` (sha256-verified) and `.installed.json` stamp | `scripts/fetch-binaries.mjs` |
| `.dev/cache/downloads/` | downloaded archives (Node tarball, ffmpeg zips, checksums) | `dev-setup.sh`, `fetch-binaries.mjs` |
| `.dev/cache/npm/` | npm cache and npm logs | npm, via `npm_config_cache` |
| `.dev/npm-prefix/` | would receive an accidental `npm -g` | `npm_config_prefix` |
| `.dev/config/` | npm user/global config files (`npmrc`, `npmrc-global`), if ever created | `env.sh` (`npm_config_userconfig`, `npm_config_globalconfig`) |
| `.dev/state/` | `XDG_STATE_HOME` (`XDG_CACHE_HOME` is `.dev/cache`) | `env.sh` |
| `.dev/tmp/` | `TMPDIR`: temp files, generated test media (`aive-test-media/`), Node's `node-compile-cache/` | `env.sh`, Node, tests |
| `.dev/fixtures/` | larger test fixtures (e.g. long e2e media) | tests |
| `.dev/aive-home/` | dev stand-in for `~/.aive` (`AIVE_HOME`) | aive, tests |
| `node_modules/` | npm dependencies (workspaces) | `npm ci` / `npm install` |

`scripts/env.sh` isolates npm from the user's config: `~/.npmrc` is **not read** while it is sourced. `XDG_CONFIG_HOME` and `XDG_DATA_HOME` are deliberately left alone, so `gh`, `git` and similar keep their normal config. `~/.curlrc` may still be read by `curl` in `dev-setup.sh`.

`scripts/env.sh` only sets environment variables (PATH prefix, npm/XDG/TMPDIR/AIVE_* paths) in the **current shell**. It does not touch shell profiles, and nothing is permanent.

`scripts/dev-clean.sh [-y]` removes `.dev/` and every `node_modules/` folder, and nothing else.

## Outside the project folder

Nothing is written there. No global installs, no Homebrew, no `npm -g`, no changes to shell profiles, PATH, launch agents or system settings. No `~/.npm`, `~/Library`, or `/tmp` usage by this project's scripts.

## Pre-existing tools used (not installed by this project)

`bash`, `git`, `gh`, `curl`, `shasum`, `awk`, `uname`, `find`, `sed`, `tar` (bsdtar, also used to unzip), `unzip`, `xattr` (macOS, only if a binary is quarantined; acts on project-local files only), and the user's Claude Code.

Claude Code itself keeps its session data in `~/.claude`. That is not created by this project.

## Network

Downloads:
- `https://nodejs.org/dist/v<version>/` — Node tarball and `SHASUMS256.txt`
- `https://ffmpeg.martin-riedl.de/` — ffmpeg and ffprobe release builds (macOS)
- `https://github.com/GyanD/codexffmpeg/releases/` — ffmpeg builds for Windows (used by CI)
- `https://github.com/BtbN/FFmpeg-Builds/releases/` — ffmpeg builds for Linux (used by CI)
- npm registry (`npm ci`)

## Fixtures

`.dev/fixtures/` is created by `scripts/make-fixtures.mjs` (`node scripts/make-fixtures.mjs`). It generates `short-20s.mp4` and `long-3h.mp4` using ffmpeg. The directory is git-ignored.

## Root `.npmrc`

A `.npmrc` file at the project root sets `cache=.dev/cache/npm`, `logs-dir=.dev/cache/npm/_logs`, `update-notifier=false`, and `fund=false`. This ensures npm keeps its cache inside the project folder even when `scripts/env.sh` has not been sourced (for example in CI or a fresh shell).
