#!/usr/bin/env bash
set -euo pipefail

# End-to-end clean-room container verification of rex-voice installation,
# Pocket TTS model download, daemon startup, real WAV synthesis, SQLite archiving,
# and MCP JSON-RPC roundtrip.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BASE_IMAGE="${REX_VOICE_TEST_IMAGE:-golang:1.26-bookworm}"
VOICES="${REX_VOICE_TEST_VOICES:-alba}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is required to run the container test." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker daemon is not running." >&2
  exit 1
fi

echo "==> Running clean-room container test (${BASE_IMAGE})"
echo "    Source: ${ROOT_DIR} (clean copy without node_modules, dist, or compiled bin/*)"

# Stream a clean snapshot of the working tree into the container so tests match a fresh clone.
tar \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='dist' \
  --exclude='bin/rex-voice-go' \
  --exclude='bin/rex-voice-play' \
  --exclude='bin/*.tmp*' \
  --exclude='.DS_Store' \
  -C "${ROOT_DIR}" \
  -cf - . \
| docker run --rm -i \
  -e "REX_VOICE_TEST_VOICES=${VOICES}" \
  "${BASE_IMAGE}" \
  bash -euo pipefail -c '
    mkdir -p /workspace
    tar -xf - -C /workspace
    cd /workspace

    echo "==> [container] Installing Node.js 22"
    apt-get update -qq
    apt-get install -y -qq --no-install-recommends curl ca-certificates xz-utils >/dev/null
    ARCH="$(dpkg --print-architecture)"
    case "${ARCH}" in
      arm64) NODE_ARCH="arm64" ;;
      amd64) NODE_ARCH="x64" ;;
      *) echo "Unsupported arch: ${ARCH}" >&2; exit 1 ;;
    esac
    NODE_VER="v22.14.0"
    curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz" \
      | tar -xJ -C /usr/local --strip-components=1
    node -v
    go version

    echo "==> [container] Running ./scripts/install.sh --install-uv --voices ${REX_VOICE_TEST_VOICES}"
    ./scripts/install.sh --install-uv --voices "${REX_VOICE_TEST_VOICES}"
    export PATH="${HOME}/.local/bin:${PATH}"

    echo "==> [container] Verifying installed binary from /tmp"
    cd /tmp
    test "$(rex-voice --version)" = "0.1.1"
    test "$(REX_VOICE_GO_BIN=/nonexistent rex-voice --version)" = "0.1.1"
    rex-voice setup >/dev/null

    echo "==> [container] Starting daemon and synthesizing real Pocket TTS clip"
    rex-voice daemon start
    rex-voice status --json

    SPEAK_JSON="$(rex-voice say --no-play --json "Container verification succeeded.")"
    echo "${SPEAK_JSON}"

    node -e '\''
      const fs = require("fs");
      const res = JSON.parse(process.argv[1]);
      if (!res.clip) throw new Error("Missing clip in speak response");
      const clip = res.clip;
      if (clip.backend !== "pocket-tts") {
        throw new Error("Expected backend=pocket-tts, got: " + clip.backend);
      }
      if (!clip.audioPath || !fs.existsSync(clip.audioPath)) {
        throw new Error("Synthesized audio file missing: " + clip.audioPath);
      }
      const buf = fs.readFileSync(clip.audioPath);
      if (buf.length < 1000 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
        throw new Error("Invalid WAV header or too small (" + buf.length + " bytes)");
      }
      if (!(clip.durationMs > 200)) {
        throw new Error("Expected durationMs > 200, got: " + clip.durationMs);
      }
      console.log("Verified Pocket TTS WAV:", clip.audioPath, buf.length, "bytes,", clip.durationMs, "ms");
    '\'' "${SPEAK_JSON}"

    echo "==> [container] Verifying SQLite archive, cue, and MCP JSON-RPC"
    LS_JSON="$(rex-voice ls --limit 5 --json)"
    node -e '\''
      const clips = JSON.parse(process.argv[1]);
      if (!Array.isArray(clips) || clips.length < 1) throw new Error("Expected archived clip in SQLite store");
      console.log("SQLite archive count:", clips.length);
    '\'' "${LS_JSON}"

    MCP_OUT="$(printf '\''{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n'\'' | rex-voice mcp)"
    node -e '\''
      const lines = process.argv[1].trim().split("\n").map((l) => JSON.parse(l));
      const tools = lines[1]?.result?.tools?.map((t) => t.name) || [];
      for (const req of ["voice_reply", "voice_cue", "voice_briefing", "voice_ask", "voice_read", "voice_control"]) {
        if (!tools.includes(req)) throw new Error("Missing MCP tool: " + req);
      }
      console.log("Verified MCP tools:", tools.join(", "));
    '\'' "${MCP_OUT}"

    rex-voice daemon stop
    echo "==> [container] ALL E2E CHECKS PASSED"
  '
