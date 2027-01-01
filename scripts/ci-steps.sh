#!/usr/bin/env bash
set -euo pipefail

# Single source of truth for rex-voice CI checks.
# Invoked by both .github/workflows/ci.yml and scripts/ci-local.sh so local
# pre-push verification stays in exact parity with GitHub Actions.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT_DIR}"

step_shell() {
  sh -n bin/rex-voice
  bash -n scripts/*.sh
  if [[ -d .githooks ]]; then
    for hook in .githooks/*; do
      [[ -f "${hook}" ]] && bash -n "${hook}"
    done
  fi
}

step_install() {
  npm ci
}

step_typecheck() {
  npm run typecheck
}

step_build() {
  npm run build
  bash scripts/build-go.sh --required
  bash scripts/build-native.sh
}

step_test_ts() {
  npm test
}

step_test_go() {
  (
    cd go
    go vet ./...
    go test -race ./...
  )
}

step_smoke() {
  ./bin/rex-voice --version
  ./bin/rex-voice setup >/dev/null
}

run_step() {
  local name="$1"
  echo "==> [ci] ${name}"
  case "${name}" in
    shell)     step_shell ;;
    install)   step_install ;;
    typecheck) step_typecheck ;;
    build)     step_build ;;
    test-ts)   step_test_ts ;;
    test-go)   step_test_go ;;
    smoke)     step_smoke ;;
    *)
      echo "Unknown CI step: ${name}" >&2
      echo "Valid steps: all shell install typecheck build test-ts test-go smoke" >&2
      exit 1
      ;;
  esac
}

TARGET="${1:-all}"
if [[ "${TARGET}" == "all" ]]; then
  for s in shell install typecheck build test-ts test-go smoke; do
    run_step "${s}"
  done
else
  run_step "${TARGET}"
fi
