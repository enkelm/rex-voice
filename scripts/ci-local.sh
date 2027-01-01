#!/usr/bin/env bash
set -euo pipefail

# Local clone of the GitHub Actions CI matrix (.github/workflows/ci.yml):
#   - ubuntu-latest: clean Ubuntu 24.04 Docker container with CI Node 22 + Go from go/go.mod
#   - macos-latest:  clean isolated temp dir + fresh HOME on macOS with CI Node 22 + Go from go/go.mod + swiftc
#
# Both targets unpack a clean snapshot (either `git archive <ref>` or the clean working tree
# without node_modules/dist/compiled bin/*) and run the exact same scripts/ci-steps.sh used by CI.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

REF=""
TARGET="auto"
SEQUENTIAL=0
REBUILD_IMAGE=0

usage() {
  cat <<'EOF'
Usage: ./scripts/ci-local.sh [options]

Run a clean-room local clone of the GitHub Actions CI pipeline.

Options:
  --ref <git-ref>     Test the exact committed tree at <git-ref> via `git archive`
                      (used by .githooks/pre-push). Defaults to the clean working tree.
  --target <target>   Matrix target to run: auto | all | ubuntu | macos
                      (default: all on macOS, ubuntu on Linux)
  --sequential        Run targets sequentially with live output instead of in parallel
  --rebuild-image     Force rebuild of the cached Ubuntu 24.04 CI Docker image
  -h, --help          Show this help text

Environment overrides:
  REX_VOICE_CI_NODE_VERSION   Exact Node 22 version for Ubuntu image / macOS fallback (default: 22.24.0)
  REX_VOICE_CI_NODE_BIN       Explicit path to a Node 22 binary for macOS target
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      REF="${2:-}"
      shift 2
      ;;
    --target)
      TARGET="${2:-}"
      shift 2
      ;;
    --sequential)
      SEQUENTIAL=1
      shift
      ;;
    --rebuild-image)
      REBUILD_IMAGE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

HOST_OS="$(uname -s)"
if [[ "${TARGET}" == "auto" ]]; then
  if [[ "${HOST_OS}" == "Darwin" ]]; then
    TARGET="all"
  else
    TARGET="ubuntu"
  fi
fi

case "${TARGET}" in
  all|ubuntu|macos) ;;
  *)
    echo "Error: invalid --target '${TARGET}' (expected auto, all, ubuntu, or macos)" >&2
    exit 1
    ;;
esac

if [[ "${TARGET}" == "macos" && "${HOST_OS}" != "Darwin" ]]; then
  echo "Error: --target macos can only run on macOS hosts (current OS: ${HOST_OS})" >&2
  exit 1
fi

RUN_UBUNTU=0
RUN_MACOS=0
case "${TARGET}" in
  all)
    RUN_UBUNTU=1
    if [[ "${HOST_OS}" == "Darwin" ]]; then
      RUN_MACOS=1
    fi
    ;;
  ubuntu) RUN_UBUNTU=1 ;;
  macos)  RUN_MACOS=1 ;;
esac

# Read a file from the target snapshot (either git ref or working tree).
read_snapshot_file() {
  local rel_path="$1"
  if [[ -n "${REF}" ]]; then
    git -C "${ROOT_DIR}" show "${REF}:${rel_path}" 2>/dev/null || true
  else
    cat "${ROOT_DIR}/${rel_path}" 2>/dev/null || true
  fi
}

GO_VERSION="$(read_snapshot_file "go/go.mod" | awk '$1 == "go" { print $2; exit }')"
GO_VERSION="${GO_VERSION:-1.26.0}"

CI_NODE_MAJOR="$(read_snapshot_file ".github/workflows/ci.yml" | sed -nE 's/^[[:space:]]*node-version:[[:space:]]*"?([0-9]+)"?.*/\1/p' | head -n 1)"
CI_NODE_MAJOR="${CI_NODE_MAJOR:-22}"
NODE_VERSION="${REX_VOICE_CI_NODE_VERSION:-22.24.0}"
if [[ "${NODE_VERSION%%.*}" != "${CI_NODE_MAJOR}" ]]; then
  echo "Warning: CI expects Node ${CI_NODE_MAJOR}.x but REX_VOICE_CI_NODE_VERSION is ${NODE_VERSION}" >&2
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/rex-voice-ci.XXXXXX")"
cleanup() {
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT

SOURCE_TAR="${TMP_ROOT}/source.tar"

# Build a clean archive once so both macOS and Ubuntu targets test the exact same tree.
if [[ -n "${REF}" ]]; then
  SHORT_SHA="$(git -C "${ROOT_DIR}" rev-parse --short "${REF}")"
  SOURCE_LABEL="git ref ${REF} (${SHORT_SHA})"
  git -C "${ROOT_DIR}" archive --format=tar "${REF}" > "${SOURCE_TAR}"
else
  SOURCE_LABEL="clean working tree"
  COPYFILE_DISABLE=1 tar \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='bin/rex-voice-go' \
    --exclude='bin/rex-voice-play' \
    --exclude='bin/*.tmp*' \
    --exclude='.DS_Store' \
    -C "${ROOT_DIR}" \
    -cf "${SOURCE_TAR}" .
fi

sha256_short() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print substr($1, 1, 12)}'
  else
    sha256sum | awk '{print substr($1, 1, 12)}'
  fi
}

# Resolve a macOS Node binary matching CI_NODE_MAJOR (downloads into ~/.cache/rex-voice-ci if needed).
resolve_macos_node_bin() {
  local cand ver major

  if [[ -n "${REX_VOICE_CI_NODE_BIN:-}" && -x "${REX_VOICE_CI_NODE_BIN}" ]]; then
    echo "${REX_VOICE_CI_NODE_BIN}"
    return 0
  fi

  # 1. Check nvm installs matching CI_NODE_MAJOR (pick highest semver).
  local nvm_dir="${NVM_DIR:-${HOME}/.nvm}"
  local best_nvm=""
  if [[ -d "${nvm_dir}/versions/node" ]]; then
    best_nvm="$(ls -d "${nvm_dir}/versions/node/v${CI_NODE_MAJOR}."* 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "${best_nvm}" && -x "${best_nvm}/bin/node" ]]; then
      echo "${best_nvm}/bin/node"
      return 0
    fi
  fi

  # 2. Check Homebrew node@<major>.
  for cand in \
    "/opt/homebrew/opt/node@${CI_NODE_MAJOR}/bin/node" \
    "/usr/local/opt/node@${CI_NODE_MAJOR}/bin/node"; do
    if [[ -x "${cand}" ]]; then
      echo "${cand}"
      return 0
    fi
  done

  # 3. Check current node on PATH if major matches.
  cand="$(command -v node 2>/dev/null || true)"
  if [[ -n "${cand}" && -x "${cand}" ]]; then
    ver="$("${cand}" -v 2>/dev/null || true)"
    major="${ver#v}"
    major="${major%%.*}"
    if [[ "${major}" == "${CI_NODE_MAJOR}" ]]; then
      echo "${cand}"
      return 0
    fi
  fi

  # 4. Check or populate local cached Node tarball in ~/.cache/rex-voice-ci.
  local arch node_arch cache_dir install_dir tmp_dir url
  arch="$(uname -m)"
  case "${arch}" in
    arm64)  node_arch="arm64" ;;
    x86_64) node_arch="x64" ;;
    *)
      echo "Error: unsupported macOS architecture '${arch}' for Node auto-download" >&2
      return 1
      ;;
  esac

  cache_dir="${HOME}/.cache/rex-voice-ci"
  install_dir="${cache_dir}/node-v${NODE_VERSION}-darwin-${node_arch}"
  if [[ -x "${install_dir}/bin/node" ]]; then
    echo "${install_dir}/bin/node"
    return 0
  fi

  echo "==> [macos] Caching Node v${NODE_VERSION} (darwin-${node_arch}) in ${install_dir}" >&2
  mkdir -p "${cache_dir}"
  tmp_dir="$(mktemp -d "${cache_dir}/.node-download.XXXXXX")"
  url="https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-${node_arch}.tar.xz"
  curl -fsSL "${url}" | tar -xJ -C "${tmp_dir}" --strip-components=1
  if [[ ! -d "${install_dir}" ]]; then
    mv "${tmp_dir}" "${install_dir}"
  else
    rm -rf "${tmp_dir}"
  fi
  echo "${install_dir}/bin/node"
}

DOCKERFILE_CONTENT=$(cat <<'DOCKERFILE'
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends \
       ca-certificates curl git build-essential xz-utils \
  && rm -rf /var/lib/apt/lists/*
ARG GO_VERSION
ARG NODE_VERSION
RUN set -eu; \
  ARCH="$(dpkg --print-architecture)"; \
  case "${ARCH}" in \
    arm64) GO_ARCH="arm64"; NODE_ARCH="arm64" ;; \
    amd64) GO_ARCH="amd64"; NODE_ARCH="x64" ;; \
    *) echo "Unsupported arch: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${GO_ARCH}.tar.gz" \
    | tar -xz -C /usr/local; \
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
    | tar -xJ -C /usr/local --strip-components=1
RUN useradd -m -s /bin/bash runner \
  && mkdir -p /workspace /cache/npm /cache/gomod /cache/gobuild /tmp/ci-home \
  && chown -R runner:runner /workspace /cache /tmp/ci-home
ENV PATH="/usr/local/go/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
USER runner
WORKDIR /workspace
DOCKERFILE
)

IMAGE_HASH="$(printf '%s\nGO=%s\nNODE=%s\n' "${DOCKERFILE_CONTENT}" "${GO_VERSION}" "${NODE_VERSION}" | sha256_short)"
UBUNTU_IMAGE="rex-voice-ci-ubuntu:node${NODE_VERSION}-go${GO_VERSION}-${IMAGE_HASH}"

ensure_ubuntu_image() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: docker is required to run the ubuntu-latest CI clone." >&2
    echo "Install/start Docker (e.g. OrbStack or Docker Desktop) and retry." >&2
    return 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "Error: Docker daemon is not running (required for ubuntu-latest CI clone)." >&2
    echo "Start OrbStack / Docker Desktop and retry." >&2
    return 1
  fi

  if [[ "${REBUILD_IMAGE}" -eq 1 ]] || ! docker image inspect "${UBUNTU_IMAGE}" >/dev/null 2>&1; then
    echo "==> [ubuntu] Building cached CI image ${UBUNTU_IMAGE} (one-time setup)"
    local ctx_dir="${TMP_ROOT}/docker-ctx"
    mkdir -p "${ctx_dir}"
    printf '%s\n' "${DOCKERFILE_CONTENT}" | docker build \
      --build-arg "GO_VERSION=${GO_VERSION}" \
      --build-arg "NODE_VERSION=${NODE_VERSION}" \
      -t "${UBUNTU_IMAGE}" \
      -f - \
      "${ctx_dir}"
  fi
}

run_ubuntu_ci() {
  local start_ts end_ts
  start_ts="$(date +%s)"
  echo "==> [ubuntu-latest] Starting clean-room CI (${UBUNTU_IMAGE})"

  docker run --rm -i \
    -e "CI=true" \
    -e "HOME=/tmp/ci-home" \
    -e "NPM_CONFIG_CACHE=/cache/npm" \
    -e "GOMODCACHE=/cache/gomod" \
    -e "GOCACHE=/cache/gobuild" \
    -v "rex-voice-ci-npm-cache:/cache/npm" \
    -v "rex-voice-ci-gomod-cache:/cache/gomod" \
    -v "rex-voice-ci-gobuild-cache:/cache/gobuild" \
    "${UBUNTU_IMAGE}" \
    bash -euo pipefail -c '
      mkdir -p /workspace /tmp/ci-home
      tar -xf - -C /workspace
      cd /workspace
      echo "    os:   $(uname -srm)"
      echo "    node: $(node -v) (npm $(npm -v))"
      echo "    go:   $(go version | awk "{print \$3}")"
      if [[ -f scripts/ci-steps.sh ]]; then
        bash scripts/ci-steps.sh all
      else
        sh -n bin/rex-voice
        bash -n scripts/*.sh
        npm ci
        npm run typecheck
        npm run build
        bash scripts/build-go.sh --required
        bash scripts/build-native.sh
        npm test
        (cd go && go vet ./... && go test -race ./...)
        ./bin/rex-voice --version
        ./bin/rex-voice setup >/dev/null
      fi
    ' < "${SOURCE_TAR}"

  end_ts="$(date +%s)"
  echo "==> [ubuntu-latest] PASSED in $((end_ts - start_ts))s"
}

run_macos_ci() {
  local node_bin="$1"
  local node_dir go_bin go_dir host_gomodcache host_gocache host_npm_cache
  local work_dir clean_home clean_tmp start_ts end_ts
  local -a clean_env

  start_ts="$(date +%s)"
  echo "==> [macos-latest] Starting clean-room CI"

  node_dir="$(dirname "${node_bin}")"
  go_bin="$(command -v go 2>/dev/null || true)"
  if [[ -z "${go_bin}" ]]; then
    echo "Error: go compiler not found on PATH (required for macos-latest CI clone)." >&2
    return 1
  fi
  go_dir="$(dirname "${go_bin}")"

  host_gomodcache="$("${go_bin}" env GOMODCACHE)"
  host_gocache="$("${go_bin}" env GOCACHE)"
  host_npm_cache="${NPM_CONFIG_CACHE:-${HOME}/.npm}"

  work_dir="${TMP_ROOT}/macos-workspace"
  clean_home="${TMP_ROOT}/macos-home"
  clean_tmp="${TMP_ROOT}/macos-tmp"
  mkdir -p "${work_dir}" "${clean_home}" "${clean_tmp}"
  tar -xf "${SOURCE_TAR}" -C "${work_dir}"

  clean_env=(
    "HOME=${clean_home}"
    "TMPDIR=${clean_tmp}"
    "USER=${USER:-$(id -un)}"
    "LOGNAME=${LOGNAME:-$(id -un)}"
    "PATH=${node_dir}:${go_dir}:/usr/bin:/bin:/usr/sbin:/sbin"
    "CI=true"
    "TERM=${TERM:-xterm-256color}"
    "LANG=${LANG:-en_US.UTF-8}"
    "NPM_CONFIG_CACHE=${host_npm_cache}"
    "GOMODCACHE=${host_gomodcache}"
    "GOCACHE=${host_gocache}"
    "GOTOOLCHAIN=go${GO_VERSION}"
  )
  if [[ -n "${DEVELOPER_DIR:-}" ]]; then
    clean_env+=("DEVELOPER_DIR=${DEVELOPER_DIR}")
  fi

  (
    cd "${work_dir}"
    env -i "${clean_env[@]}" bash -euo pipefail -c '
      echo "    os:     $(uname -srm)"
      echo "    node:   $(node -v) (npm $(npm -v))"
      echo "    go:     $(go version | awk "{print \$3}")"
      echo "    swiftc: $(swiftc --version 2>/dev/null | head -n 1 || echo unavailable)"
      if [[ -f scripts/ci-steps.sh ]]; then
        bash scripts/ci-steps.sh all
      else
        sh -n bin/rex-voice
        bash -n scripts/*.sh
        npm ci
        npm run typecheck
        npm run build
        bash scripts/build-go.sh --required
        bash scripts/build-native.sh
        npm test
        (cd go && go vet ./... && go test -race ./...)
        ./bin/rex-voice --version
        ./bin/rex-voice setup >/dev/null
      fi
    '
  )

  end_ts="$(date +%s)"
  echo "==> [macos-latest] PASSED in $((end_ts - start_ts))s"
}

echo "==> Local CI clone (.github/workflows/ci.yml)"
echo "    source: ${SOURCE_LABEL}"
echo "    matrix: ubuntu=${RUN_UBUNTU} macos=${RUN_MACOS} (Node ${CI_NODE_MAJOR}.x, Go ${GO_VERSION})"

MACOS_NODE_BIN=""
if [[ "${RUN_MACOS}" -eq 1 ]]; then
  MACOS_NODE_BIN="$(resolve_macos_node_bin)"
fi
if [[ "${RUN_UBUNTU}" -eq 1 ]]; then
  ensure_ubuntu_image
fi

OVERALL_START="$(date +%s)"

if [[ "${RUN_UBUNTU}" -eq 1 && "${RUN_MACOS}" -eq 1 && "${SEQUENTIAL}" -eq 0 ]]; then
  echo "==> Running ubuntu-latest and macos-latest in parallel..."
  UBUNTU_LOG="${TMP_ROOT}/ubuntu.log"
  MACOS_LOG="${TMP_ROOT}/macos.log"

  run_ubuntu_ci >"${UBUNTU_LOG}" 2>&1 &
  UBUNTU_PID=$!
  run_macos_ci "${MACOS_NODE_BIN}" >"${MACOS_LOG}" 2>&1 &
  MACOS_PID=$!

  UBUNTU_RC=0
  MACOS_RC=0
  wait "${UBUNTU_PID}" || UBUNTU_RC=$?
  wait "${MACOS_PID}" || MACOS_RC=$?

  if [[ "${UBUNTU_RC}" -eq 0 ]]; then
    echo "  [PASS] ubuntu-latest"
  else
    echo "  [FAIL] ubuntu-latest (exit ${UBUNTU_RC})" >&2
  fi
  if [[ "${MACOS_RC}" -eq 0 ]]; then
    echo "  [PASS] macos-latest"
  else
    echo "  [FAIL] macos-latest (exit ${MACOS_RC})" >&2
  fi

  if [[ "${UBUNTU_RC}" -ne 0 ]]; then
    echo "" >&2
    echo "================ ubuntu-latest failure log ================" >&2
    cat "${UBUNTU_LOG}" >&2
  fi
  if [[ "${MACOS_RC}" -ne 0 ]]; then
    echo "" >&2
    echo "================ macos-latest failure log ================" >&2
    cat "${MACOS_LOG}" >&2
  fi

  if [[ "${UBUNTU_RC}" -ne 0 || "${MACOS_RC}" -ne 0 ]]; then
    exit 1
  fi
else
  if [[ "${RUN_MACOS}" -eq 1 ]]; then
    run_macos_ci "${MACOS_NODE_BIN}"
  fi
  if [[ "${RUN_UBUNTU}" -eq 1 ]]; then
    run_ubuntu_ci
  fi
fi

OVERALL_END="$(date +%s)"
echo "==> ALL LOCAL CI CHECKS PASSED in $((OVERALL_END - OVERALL_START))s"
