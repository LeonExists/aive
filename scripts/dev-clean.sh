#!/usr/bin/env bash
# Removes everything the dev setup created: ./.dev and every node_modules folder in the repo.
# Usage: scripts/dev-clean.sh [-y]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

targets=()
[ -e .dev ] && targets+=("$ROOT/.dev")
while IFS= read -r d; do
  targets+=("$d")
done < <(find "$ROOT" -path "$ROOT/.dev" -prune -o -path "$ROOT/.git" -prune -o -name node_modules -type d -prune -print)

if [ "${#targets[@]}" -eq 0 ]; then
  echo "Nothing to remove."
  exit 0
fi

echo "Will remove:"
printf '  %s\n' "${targets[@]}"

if [ "${1:-}" != "-y" ]; then
  read -r -p "Proceed? [y/N] " answer
  case "$answer" in
    y | Y | yes | YES) ;;
    *) echo "Aborted."; exit 1 ;;
  esac
fi

for t in "${targets[@]}"; do
  rm -rf -- "$t"
  echo "removed $t"
done
