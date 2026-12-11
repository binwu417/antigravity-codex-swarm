#!/usr/bin/env bash
set -euo pipefail

TARGET_DIR="${CODEX_SWARM_TARGET_DIR:-$HOME/.gemini/config/plugins/codex-swarm}"

if [[ ! -d "$TARGET_DIR" ]]; then
  echo "[codex-swarm] Not installed at $TARGET_DIR"
  exit 0
fi

rm -rf "$TARGET_DIR"
echo "[codex-swarm] Removed $TARGET_DIR"
echo "Restart Antigravity or refresh MCP Servers to unload the server cleanly."
