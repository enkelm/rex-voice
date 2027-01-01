#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SRC_FILE="${ROOT_DIR}/native/rex-voice-play.swift"
OUT_DIR="${ROOT_DIR}/bin"
OUT_BIN="${OUT_DIR}/rex-voice-play"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "rex-voice: skipping native macOS audio player build on $(uname -s)"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "rex-voice: swiftc not found; skipping native player build (will fall back to afplay)" >&2
  exit 0
fi

mkdir -p "${OUT_DIR}"
TMP_BIN="${OUT_BIN}.tmp.$$"
trap 'rm -f "${TMP_BIN}"' EXIT

swiftc -O \
  -framework AVFoundation \
  -framework CoreAudio \
  -framework CoreGraphics \
  -framework IOKit \
  "${SRC_FILE}" \
  -o "${TMP_BIN}"

chmod +x "${TMP_BIN}"
mv -f "${TMP_BIN}" "${OUT_BIN}"
trap - EXIT
echo "rex-voice: built ${OUT_BIN}"
