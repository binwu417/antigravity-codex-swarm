#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${CODEX_SWARM_TARGET_DIR:-$HOME/.gemini/config/plugins/codex-swarm}"

echo "[codex-swarm] Installing to: $TARGET_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 20) is required." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required." >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"

# Preserve existing runtime data/ if upgrading in place
rsync -a --delete \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'data' \
  --exclude '.DS_Store' \
  "$SCRIPT_DIR/" "$TARGET_DIR/"

cd "$TARGET_DIR"
echo "[codex-swarm] Installing dependencies and building MCP App UI..."
npm install --no-audit --no-fund

# Trigger live MCP server reload when invoked inside Antigravity
if [[ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  curl -sf -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName": "codex-swarm_codex_swarm"}' \
    "http://${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1 || true
fi

echo ""
echo "[codex-swarm] Installed successfully!"
echo "  - Plugin path : $TARGET_DIR"
echo "  - Skills      : /codex-swarm (蜂群模式), /codex-subagent (普通 Subagent)"
echo "  - Dashboard   : Open 'Codex Swarm' from Antigravity Left Sidebar or Side Pane '+' menu"
echo "  (If the sidebar entry does not appear immediately, refresh MCP Servers or restart Antigravity.)"
