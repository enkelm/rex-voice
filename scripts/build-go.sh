#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
GO_DIR="${ROOT_DIR}/go"
OUT_DIR="${ROOT_DIR}/bin"
OUT_BIN="${OUT_DIR}/rex-voice-go"
REQUIRED=0
VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --required)
      REQUIRED=1
      shift
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    *)
      echo "Usage: $0 [--required] [--version <semver>]" >&2
      exit 1
      ;;
  esac
done

if ! command -v go >/dev/null 2>&1; then
  if [[ "${REQUIRED}" -eq 1 ]]; then
    echo "rex-voice: go compiler not found on PATH" >&2
    exit 1
  fi
  echo "rex-voice: go not found; skipping Go daemon/CLI build (Node runtime will be used)" >&2
  exit 0
fi

if [[ -z "${VERSION}" ]] && command -v node >/dev/null 2>&1 && [[ -f "${ROOT_DIR}/package.json" ]]; then
  VERSION="$(node -p "require('${ROOT_DIR}/package.json').version" 2>/dev/null || true)"
fi
VERSION="${VERSION:-0.1.2}"

mkdir -p "${OUT_DIR}"
TMP_BIN="${OUT_BIN}.tmp.$$"
trap 'rm -f "${TMP_BIN}"' EXIT

(
  cd "${GO_DIR}"
  go build \
    -trimpath \
    -ldflags="-s -w -X main.version=${VERSION}" \
    -o "${TMP_BIN}" \
    ./cmd/rex-voice
)

chmod +x "${TMP_BIN}"
mv -f "${TMP_BIN}" "${OUT_BIN}"
trap - EXIT
echo "rex-voice: built ${OUT_BIN} (v${VERSION})"
