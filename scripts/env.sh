# shellcheck shell=bash
# Source this file (bash or zsh) to use the project-local toolchain in the CURRENT shell only:
#   source scripts/env.sh
# Quiet when all is well. Idempotent. Writes nothing outside ./.dev/.

if [ -n "${ZSH_VERSION:-}" ]; then
  eval '_aive_env_src="${(%):-%x}"'
else
  _aive_env_src="${BASH_SOURCE[0]}"
fi
AIVE_DEV_ROOT="$(cd "$(dirname "$_aive_env_src")/.." && pwd -P)"
unset _aive_env_src
export AIVE_DEV_ROOT
_aive_dev="$AIVE_DEV_ROOT/.dev"

# PATH (prepend once)
case ":${PATH}:" in
  *":$_aive_dev/node/bin:"*) ;;
  *) export PATH="$_aive_dev/node/bin:$_aive_dev/bin:$AIVE_DEV_ROOT/node_modules/.bin:$PATH" ;;
esac

# npm: cache and (accidental) global prefix stay inside the project
export npm_config_cache="$_aive_dev/cache/npm"
export npm_config_prefix="$_aive_dev/npm-prefix"
export npm_config_userconfig="$_aive_dev/config/npmrc"
export npm_config_globalconfig="$_aive_dev/config/npmrc-global"
export npm_config_update_notifier=false
export npm_config_fund=false

# Caches and state go into .dev (XDG_CONFIG_HOME/XDG_DATA_HOME are left alone so gh/git config keep working)
export XDG_CACHE_HOME="$_aive_dev/cache"
export XDG_STATE_HOME="$_aive_dev/state"

# Temp files and Node REPL history
export TMPDIR="$_aive_dev/tmp"
mkdir -p "$TMPDIR"
export NODE_REPL_HISTORY=""

# aive itself
export AIVE_HOME="$_aive_dev/aive-home"
export AIVE_FFMPEG="$_aive_dev/bin/ffmpeg"
export AIVE_FFPROBE="$_aive_dev/bin/ffprobe"
export AIVE_WHISPER_CLI="$_aive_dev/bin/whisper-cli"
export AIVE_WHISPER_CLI_METAL="$_aive_dev/bin/whisper-cli-metal"

if [ ! -x "$_aive_dev/node/bin/node" ]; then
  echo "aive env: .dev/node is missing - run scripts/dev-setup.sh" >&2
fi
unset _aive_dev
