#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

PREFIX="${REX_VOICE_PREFIX:-${HOME}/.local/bin}"
DO_LINK=1
SKIP_GO=0
SKIP_NATIVE=0
SKIP_MODELS=0
INSTALL_UV=0
VOICES=""
WHISPER_MODEL=""
DO_INIT=1
DO_START=0

usage() {
  cat <<'EOF'
Usage: ./scripts/install.sh [options]

Build rex-voice (TypeScript CLI/TUI, optional Go daemon/CLI, and optional macOS CoreAudio helper),
pre-warm local TTS models, and link the `rex-voice` launcher onto PATH.

Options:
  --prefix <dir>           Directory for the `rex-voice` symlink (default: ~/.local/bin)
  --no-link                Build only; do not create a symlink in --prefix
  --skip-go                Skip building the Go binary (use Node.js runtime only)
  --skip-native            Skip building the macOS CoreAudio helper (bin/rex-voice-play)
  --skip-models            Skip pre-downloading Pocket TTS models (downloads lazily on first speak)
  --install-uv             Install `uv` automatically if missing so Pocket TTS can be pre-warmed
  --voices <csv>           Pocket TTS voices to pre-cache (default: alba,marius,fantine,cosette)
  --whisper-model <name>   Also download a whisper.cpp GGML model (e.g. tiny.en, base.en)
  --no-init                Do not initialize ~/.config/rex-voice/config.json if missing
  --start                  Start the background daemon after installation
  -h, --help               Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix)
      PREFIX="${2:-}"
      shift 2
      ;;
    --no-link)
      DO_LINK=0
      shift
      ;;
    --skip-go)
      SKIP_GO=1
      shift
      ;;
    --skip-native)
      SKIP_NATIVE=1
      shift
      ;;
    --skip-models)
      SKIP_MODELS=1
      shift
      ;;
    --install-uv)
      INSTALL_UV=1
      shift
      ;;
    --voices)
      VOICES="${2:-}"
      shift 2
      ;;
    --whisper-model)
      WHISPER_MODEL="${2:-}"
      shift 2
      ;;
    --no-init)
      DO_INIT=0
      shift
      ;;
    --start)
      DO_START=1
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

echo "==> Checking prerequisites"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required (not found on PATH)." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [[ "${NODE_MAJOR}" -lt 22 ]]; then
  echo "Error: Node.js 22+ is required (found $(node -v))." >&2
  exit 1
fi
echo "  node:   $(node -v)"

if command -v go >/dev/null 2>&1 && [[ "${SKIP_GO}" -eq 0 ]]; then
  echo "  go:     $(go version | awk '{print $3}')"
elif [[ "${SKIP_GO}" -eq 1 ]]; then
  echo "  go:     skipped (--skip-go)"
else
  echo "  go:     not found (optional; falling back to Node.js daemon)"
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  if command -v swiftc >/dev/null 2>&1 && [[ "${SKIP_NATIVE}" -eq 0 ]]; then
    echo "  swiftc: found (CoreAudio routing enabled)"
  elif [[ "${SKIP_NATIVE}" -eq 1 ]]; then
    echo "  swiftc: skipped (--skip-native)"
  else
    echo "  swiftc: not found (optional; will fall back to afplay)"
  fi
fi

if command -v uvx >/dev/null 2>&1; then
  echo "  uvx:    found (local Pocket TTS available)"
elif [[ "${INSTALL_UV}" -eq 1 ]]; then
  echo "  uvx:    not found (will install uv during model setup)"
else
  echo "  uvx:    not found (optional; pass --install-uv for local Pocket TTS or use macOS say / HTTP TTS)"
fi

echo "==> Installing Node dependencies"
cd "${ROOT_DIR}"
if [[ -f package-lock.json ]]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

echo "==> Building TypeScript CLI and Voice Inbox TUI"
npm run build
chmod +x "${ROOT_DIR}/bin/rex-voice"

if [[ "${SKIP_GO}" -eq 0 ]]; then
  echo "==> Building Go daemon and CLI"
  bash "${ROOT_DIR}/scripts/build-go.sh"
fi

if [[ "${SKIP_NATIVE}" -eq 0 ]]; then
  echo "==> Building native macOS CoreAudio helper"
  bash "${ROOT_DIR}/scripts/build-native.sh"
fi

LAUNCHER="${ROOT_DIR}/bin/rex-voice"
if [[ "${DO_LINK}" -eq 1 ]]; then
  echo "==> Linking rex-voice into ${PREFIX}"
  mkdir -p "${PREFIX}"
  TARGET="${PREFIX}/rex-voice"
  if [[ -e "${TARGET}" && ! -L "${TARGET}" ]]; then
    echo "Warning: ${TARGET} already exists and is not a symlink; leaving it untouched." >&2
    echo "         Run '${LAUNCHER}' directly or remove ${TARGET} and re-run install.sh." >&2
  else
    ln -sf "${LAUNCHER}" "${TARGET}"
    echo "  linked: ${TARGET} -> ${LAUNCHER}"
  fi
fi

CFG_PATH="$("${LAUNCHER}" config path)"
if [[ "${DO_INIT}" -eq 1 && ! -f "${CFG_PATH}" ]]; then
  echo "==> Initializing default config at ${CFG_PATH}"
  "${LAUNCHER}" config init >/dev/null
fi

if [[ "${SKIP_MODELS}" -eq 0 ]]; then
  echo "==> Installing and pre-warming speech models"
  MODEL_ARGS=()
  [[ "${INSTALL_UV}" -eq 1 ]] && MODEL_ARGS+=(--install-uv)
  [[ -n "${VOICES}" ]] && MODEL_ARGS+=(--voices "${VOICES}")
  [[ -n "${WHISPER_MODEL}" ]] && MODEL_ARGS+=(--whisper-model "${WHISPER_MODEL}")
  bash "${ROOT_DIR}/scripts/install-models.sh" "${MODEL_ARGS[@]}"
else
  echo "==> Skipping model pre-warm (--skip-models)"
fi

echo "==> Verifying installation"
echo "  version: $("${LAUNCHER}" --version)"
if [[ -x "${ROOT_DIR}/bin/rex-voice-play" ]]; then
  DEV_COUNT="$("${ROOT_DIR}/bin/rex-voice-play" --list-devices 2>/dev/null | node -e 'const fs=require("fs"); try { const d=JSON.parse(fs.readFileSync(0,"utf8")); console.log(Array.isArray(d)?d.length:0); } catch { console.log(0); }')"
  echo "  audio:   ${DEV_COUNT} CoreAudio output device(s) detected"
fi

if [[ "${DO_START}" -eq 1 ]]; then
  echo "==> Starting daemon"
  "${LAUNCHER}" daemon start
fi

if [[ "${DO_LINK}" -eq 1 ]]; then
  case ":${PATH}:" in
    *":${PREFIX}:"*) ;;
    *)
      echo ""
      echo "Note: ${PREFIX} is not on your PATH. Add this to your shell profile:"
      echo "  export PATH=\"${PREFIX}:\$PATH\""
      ;;
  esac
fi

echo ""
echo "Done. Next steps:"
echo "  rex-voice daemon start"
echo "  rex-voice say \"rex-voice is ready.\""
echo "  rex-voice setup"
