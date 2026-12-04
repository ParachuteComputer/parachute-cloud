#!/usr/bin/env bash
# Builds dist/parachute-chatgpt-plugin.zip, the package uploaded at platform.openai.com/plugins, and validates it.
#   ./build-zip.sh             validate the files, pack, validate the ZIP, then the live URLs and OAuth discovery
#   ./build-zip.sh --offline   the same without the live checks
set -euo pipefail
cd "$(dirname "$0")"

online=--online
[[ "${1:-}" == "--offline" ]] && online=

FILES=(plugin.json mcp.json skills/parachute/SKILL.md assets/parachute-icon.png)
ZIP=dist/parachute-chatgpt-plugin.zip

node validate.mjs
rm -rf dist
mkdir -p dist
# -X: no extra file attributes; -D: no directory entries. Paths stay relative to this folder (plugin.json at the root).
zip -X -D -q "$ZIP" "${FILES[@]}"
node validate.mjs --zip "$ZIP" $online
