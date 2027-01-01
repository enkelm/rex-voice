#!/usr/bin/env bash
set -euo pipefail

# Pre-download and warm local speech models used by rex-voice.
#
# By default, pre-caches the Pocket TTS Python environment (via uvx) and its
# default model + agent voice embeddings so the first `rex-voice say` does not
# block or time out on cold Hugging Face downloads.

VOICES="alba,marius,fantine,cosette"
INSTALL_UV=0
REQUIRED=0
WHISPER_MODEL=""

usage() {
  cat <<'EOF'
Usage: ./scripts/install-models.sh [options]

Pre-download local speech models for rex-voice so first synthesis is fast and works offline.

Options:
  --install-uv             Install `uv` automatically if neither `pocket-tts` nor `uvx` is found
  --voices <csv>           Comma-separated Pocket TTS voices to pre-cache
                           (default: alba,marius,fantine,cosette)
  --whisper-model <name>   Download a whisper.cpp GGML model (e.g. tiny.en, base.en, small.en, base)
                           into ~/.local/share/rex-voice/models/ and set stt.localModel in config
  --required               Exit non-zero if Pocket TTS / uvx is unavailable
  -h, --help               Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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
    --required)
      REQUIRED=1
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

# Ensure common user bin directories are searchable.
for _d in /opt/homebrew/bin /usr/local/bin "${HOME}/.local/bin" "${HOME}/.cargo/bin"; do
  case ":${PATH}:" in
    *":${_d}:"*) ;;
    *) [[ -d "${_d}" ]] && export PATH="${_d}:${PATH}" ;;
  esac
done

resolve_pocket_cmd() {
  if command -v pocket-tts >/dev/null 2>&1; then
    POCKET_CMD=(pocket-tts)
    return 0
  fi
  if command -v uvx >/dev/null 2>&1; then
    POCKET_CMD=(uvx --with 'tokenizers<1' pocket-tts)
    return 0
  fi
  return 1
}

if ! resolve_pocket_cmd; then
  if [[ "${INSTALL_UV}" -eq 1 ]]; then
    echo "==> Installing uv (for Pocket TTS)"
    if ! command -v curl >/dev/null 2>&1; then
      echo "Error: curl is required to install uv." >&2
      exit 1
    fi
    curl -LsSf https://astral.sh/uv/install.sh | sh
    export PATH="${HOME}/.local/bin:${HOME}/.cargo/bin:${PATH}"
  fi
fi

if resolve_pocket_cmd; then
  echo "==> Pre-warming Pocket TTS model and voice embeddings (${VOICES})"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR}"' EXIT

  IFS=',' read -r -a VOICE_LIST <<< "${VOICES}"
  for raw_voice in "${VOICE_LIST[@]}"; do
    voice="$(printf '%s' "${raw_voice}" | tr -d '[:space:]')"
    [[ -z "${voice}" ]] && continue
    out_wav="${TMP_DIR}/${voice}.wav"
    echo "  caching voice: ${voice}"
    "${POCKET_CMD[@]}" generate --text "Ready." --voice "${voice}" --output-path "${out_wav}" -q
    if [[ ! -s "${out_wav}" ]] || [[ "$(wc -c < "${out_wav}")" -le 44 ]]; then
      echo "Error: Pocket TTS produced an invalid WAV while warming voice '${voice}'." >&2
      exit 1
    fi
  done
  echo "  pocket-tts: ready"
else
  if [[ "${REQUIRED}" -eq 1 ]]; then
    echo "Error: neither 'pocket-tts' nor 'uvx' is installed. Install uv (https://docs.astral.sh/uv/) or pass --install-uv." >&2
    exit 1
  fi
  echo "  pocket-tts: skipped (uvx not found; install uv or re-run with --install-uv for local neural TTS)"
fi

if [[ -n "${WHISPER_MODEL}" ]]; then
  if ! command -v curl >/dev/null 2>&1; then
    echo "Error: curl is required to download whisper.cpp models." >&2
    exit 1
  fi
  DATA_DIR="${REX_VOICE_DATA_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/rex-voice}"
  MODELS_DIR="${DATA_DIR}/models"
  mkdir -p "${MODELS_DIR}"

  MODEL_FILE="ggml-${WHISPER_MODEL}.bin"
  DEST_PATH="${MODELS_DIR}/${MODEL_FILE}"
  MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_FILE}"

  if [[ -s "${DEST_PATH}" ]]; then
    echo "==> Whisper model already present: ${DEST_PATH}"
  else
    echo "==> Downloading whisper.cpp model (${MODEL_FILE})"
    TMP_MODEL="${DEST_PATH}.tmp.$$"
    curl -fL --progress-bar "${MODEL_URL}" -o "${TMP_MODEL}"
    mv -f "${TMP_MODEL}" "${DEST_PATH}"
    echo "  saved: ${DEST_PATH}"
  fi

  CFG_PATH="${REX_VOICE_CONFIG:-${XDG_CONFIG_HOME:-${HOME}/.config}/rex-voice/config.json}"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const path = require("path");
      const cfgPath = process.argv[1];
      const modelPath = process.argv[2];
      let cfg = {};
      if (fs.existsSync(cfgPath)) {
        cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      }
      cfg.stt = { ...(cfg.stt || {}), localModel: modelPath };
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
    ' "${CFG_PATH}" "${DEST_PATH}"
    echo "  configured stt.localModel in ${CFG_PATH}"
  fi
fi
