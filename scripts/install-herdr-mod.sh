#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
SRC_DIR="${REPO_ROOT}/mods/kettu-sync"
DEST_DIR="${HERDR_HOME}/mods/kettu-sync"

if [[ ! -d "${SRC_DIR}" ]]; then
  echo "Error: mod source folder not found at ${SRC_DIR}" >&2
  exit 1
fi

mkdir -p "${HERDR_HOME}/mods" "${HERDR_HOME}/data/kettu-sync"
rm -rf "${DEST_DIR}.tmp"
cp -r "${SRC_DIR}" "${DEST_DIR}.tmp"
rm -rf "${DEST_DIR}"
mv "${DEST_DIR}.tmp" "${DEST_DIR}"

echo "Installed Herdr mod to ${DEST_DIR}"

if command -v herdr-app >/dev/null 2>&1; then
  echo "Running herdr-app check..."
  herdr-app check "${DEST_DIR}"
fi

cat <<'EOF'

Optional keyboard shortcuts (merge into ~/.config/herdr-app/keys.json):
  "global": { "ctrl-shift-y": "mod.open:kettu-sync" }
  "mod:kettu-sync": { "ctrl-r": "kettu-sync.refresh" }
EOF
