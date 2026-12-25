#!/usr/bin/env bash
# Claude Auto Switcher for Antigravity — 1-line Installer & Updater (macOS / Linux)
# Usage: curl -fsSL https://devbaoo.github.io/claude-auto-switcher/install.sh | bash
set -euo pipefail

REPO="devbaoo/claude-auto-switcher"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 20+ is required on PATH. Install from https://nodejs.org and try again." >&2
  exit 1
fi
if ! command -v unzip >/dev/null 2>&1; then
  echo "Error: unzip is required on PATH." >&2
  exit 1
fi

echo "Fetching latest release for ${REPO}..."
RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: claude-auto-switcher-installer" "https://api.github.com/repos/${REPO}/releases/latest")"

TAG="$(printf '%s' "$RELEASE_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.tag_name||'');")"
ZIP_URL="$(printf '%s' "$RELEASE_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const a=(d.assets||[]).find(x=>/^claude-auto-switcher-.*\.zip$/.test(x.name)); console.log(a?a.browser_download_url:'');")"

if [ -z "$ZIP_URL" ]; then
  echo "Error: Could not find a release zip asset in ${TAG:-latest}." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading Claude Auto Switcher ${TAG}..."
curl -fsSL "$ZIP_URL" -o "${TMP_DIR}/release.zip"
unzip -q "${TMP_DIR}/release.zip" -d "${TMP_DIR}/pkg"

node "${TMP_DIR}/pkg/scripts/install-plugin.mjs" --copy

echo ""
echo "Claude Auto Switcher ${TAG} is installed!"
echo "First-time install: reload Antigravity once. Updates reload the Sidecar automatically."
