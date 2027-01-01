#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ ! -d "${ROOT_DIR}/.git" && ! -f "${ROOT_DIR}/.git" ]]; then
  echo "rex-voice: not a git repository; skipping hook installation"
  exit 0
fi

chmod +x "${ROOT_DIR}/.githooks/pre-push" "${ROOT_DIR}/scripts/ci-local.sh" "${ROOT_DIR}/scripts/ci-steps.sh" "${ROOT_DIR}/scripts/install-hooks.sh"
git -C "${ROOT_DIR}" config core.hooksPath .githooks
echo "rex-voice: configured git core.hooksPath -> .githooks (pre-push local CI enabled)"
