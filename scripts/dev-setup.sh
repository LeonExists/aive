#!/usr/bin/env bash
# Installs the project-local toolchain into ./.dev (Node, ffmpeg, ffprobe, whisper-cli, whisper models, npm deps).
# Idempotent. Installs nothing outside the project folder. See DEV-FOOTPRINT.md.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

DEV="$ROOT/.dev"
DOWNLOADS="$DEV/cache/downloads"
mkdir -p "$DOWNLOADS" "$DEV/tmp"
export TMPDIR="$DEV/tmp"

NODE_VERSION="$(tr -d '[:space:]' < .node-version)"
NODE_DIST="https://nodejs.org/dist/v${NODE_VERSION}"

# --- platform -> Node archive name + pinned sha256 (add Windows/Linux ffmpeg in T13) ------------
# The pinned hashes are authoritative; SHASUMS256.txt is only a cross-check. Bump both with .node-version.
PLATFORM="$(uname -s)-$(uname -m)"
case "$PLATFORM" in
  Darwin-arm64)
    NODE_PLATFORM="darwin-arm64"
    NODE_SHA256="1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe" ;;
  Darwin-x86_64)
    NODE_PLATFORM="darwin-x64"
    NODE_SHA256="beb83702da2b17cef03a9b714ece776ccdc4cc424c21d6403e4f5d12d9a74ce8" ;;
  Linux-x86_64)
    NODE_PLATFORM="linux-x64"
    NODE_SHA256="a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c" ;;
  *) echo "Unsupported platform: $PLATFORM" >&2; exit 1 ;;
esac
NODE_ARCHIVE="node-v${NODE_VERSION}-${NODE_PLATFORM}.tar.gz"

# Fail early (before downloading Node) if there is no pinned ffmpeg build for this platform.
# Windows devs: use CI or WSL — the native Windows toolchain is not supported for local dev.
case "$NODE_PLATFORM" in
  darwin-arm64|linux-x64) ;;
  *)
    echo "No pinned ffmpeg/ffprobe build for ${NODE_PLATFORM} yet." >&2
    echo "Windows devs: use CI (see .github/workflows/ci.yml) or WSL for local development." >&2
    echo "Add an entry to PLATFORMS in scripts/fetch-binaries.mjs and to the case above in scripts/dev-setup.sh." >&2
    exit 1 ;;
esac

# --- Node ------------------------------------------------------------------------------------
if [ -x "$DEV/node/bin/node" ] && [ "$("$DEV/node/bin/node" --version)" = "v${NODE_VERSION}" ]; then
  echo "[node] v${NODE_VERSION} already installed"
else
  echo "[node] downloading ${NODE_ARCHIVE}"
  curl -fsSL -o "$DOWNLOADS/SHASUMS256-v${NODE_VERSION}.txt" "${NODE_DIST}/SHASUMS256.txt"
  curl -fsSL -o "$DOWNLOADS/${NODE_ARCHIVE}" "${NODE_DIST}/${NODE_ARCHIVE}"
  actual="$(shasum -a 256 "$DOWNLOADS/${NODE_ARCHIVE}" | awk '{ print $1 }')"
  if [ "$NODE_SHA256" != "$actual" ]; then
    echo "[node] sha256 mismatch for ${NODE_ARCHIVE}: pinned '${NODE_SHA256}', got '${actual}'" >&2
    rm -f "$DOWNLOADS/${NODE_ARCHIVE}"
    exit 1
  fi
  listed="$(awk -v f="$NODE_ARCHIVE" '$2 == f { print $1 }' "$DOWNLOADS/SHASUMS256-v${NODE_VERSION}.txt")"
  if [ "$listed" != "$actual" ]; then
    echo "[node] WARNING: SHASUMS256.txt lists '${listed}' for ${NODE_ARCHIVE}, which differs from the pinned hash (pin is authoritative)" >&2
  fi
  echo "[node] sha256 ok (${actual})"
  rm -rf "$DEV/node" "$DOWNLOADS/node-extract"
  mkdir -p "$DOWNLOADS/node-extract"
  tar -xzf "$DOWNLOADS/${NODE_ARCHIVE}" -C "$DOWNLOADS/node-extract"
  mv "$DOWNLOADS/node-extract/node-v${NODE_VERSION}-${NODE_PLATFORM}" "$DEV/node"
  rmdir "$DOWNLOADS/node-extract"
fi

# shellcheck source=env.sh
source "$ROOT/scripts/env.sh"

# --- ffmpeg / ffprobe / whisper-cli (macOS arm64 builds whisper.cpp from source with a local CMake) ----
node "$ROOT/scripts/fetch-binaries.mjs"

# --- whisper models (tiny.en, base) into $AIVE_HOME/models/whisper ----------------------------------
node "$ROOT/scripts/fetch-models.mjs"

# --- npm dependencies --------------------------------------------------------------------------
if [ -f package-lock.json ]; then
  echo "[npm] npm ci"
  npm ci
else
  echo "[npm] no package-lock.json yet: npm install"
  npm install
fi

cat <<SUMMARY

Dev toolchain ready (everything lives in $DEV):
  node $(node --version)      $DEV/node/bin/node
  npm  $(npm --version)         $DEV/node/bin/npm
  ffmpeg / ffprobe            $DEV/bin/
  whisper-cli (CPU)           $DEV/bin/whisper-cli   (Metal GPU build: AIVE_WHISPER_METAL=1 or --with-metal)
  whisper models              $DEV/aive-home/models/whisper
  cmake + whisper.cpp build   $DEV/tools, $DEV/build (macOS only)
  npm cache                   $DEV/cache/npm
  downloads cache             $DOWNLOADS
  temp dir                    $DEV/tmp
  aive home (dev)             $DEV/aive-home
  node_modules                $ROOT/node_modules

Use it:  source scripts/env.sh
Remove:  scripts/dev-clean.sh
SUMMARY
