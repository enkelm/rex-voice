# Configuration

`rex-voice` reads JSON settings from `~/.config/rex-voice/config.json` (or `REX_VOICE_CONFIG`) and applies environment variable overrides on top.

Initialize or inspect your config from the CLI:

```bash
rex-voice config path
rex-voice config init
rex-voice config show
```

## Quick configuration commands

```bash
# Default mode
rex-voice config set-mode auto

# Subagent and worker reply policy (suppress, cue, or speak)
rex-voice config set-subagent cue --cue done

# Mobile push notifications via ntfy
rex-voice config set-ntfy my-private-rex-voice-topic
rex-voice config set-ntfy my-topic --server https://ntfy.example.com --token tk_...

# OpenAI-compatible LLM summarizer for Stop hooks and /speak condensing
rex-voice config set-summarizer http://127.0.0.1:8000/v1 --model qwen3-8b
rex-voice config clear-summarizer

# OpenAI-compatible STT server
rex-voice config set-stt http://127.0.0.1:8000/v1 --model whisper-1 --language en
rex-voice config clear-stt
```

You can also edit mode, output device, TTS backend/voices, presence settings, and the summarizer model live from the Settings tab in `rex-voice ui` or the web UI at `http://127.0.0.1:47821/`.

## Environment variables

### Daemon and storage

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_CONFIG` | `~/.config/rex-voice/config.json` | Path to JSON config file |
| `REX_VOICE_DATA_DIR` | `~/.local/share/rex-voice` | Directory for clips, SQLite database, and cues |
| `REX_VOICE_HOST` | `127.0.0.1` | HTTP bind host |
| `REX_VOICE_PORT` | `47821` | HTTP bind port |
| `REX_VOICE_SOCKET` | `<dataDir>/rex-voice.sock` | Local socket path |
| `REX_VOICE_MODE` | `auto` | Global mode: `auto`, `on`, or `off` |

### Presence and audio routing

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_DESKTOP_PRESENCE` | `1` | Set to `0` to disable macOS desktop presence routing in `auto` mode |
| `REX_VOICE_DESKTOP_IDLE_SEC` | `300` | HID idle threshold in seconds before treating desktop as away |
| `REX_VOICE_SUPPRESS_DURING_MIC` | `1` | Set to `0` to allow local speaker playback while a microphone is active |
| `REX_VOICE_DUCK_OTHER_AUDIO` | `1` | Set to `0` to disable lowering other apps' audio on macOS while speaking locally |
| `REX_VOICE_DUCK_LEVEL` | `0.25` | Target volume multiplier (`0.0` to `1.0`) for other macOS apps while speaking (`0.0` mutes them) |
| `REX_VOICE_SUBAGENT_MODE` | `suppress` | Subagent and ephemeral worker Stop hook mode: `suppress`, `cue`, or `speak` |
| `REX_VOICE_SUBAGENT_CUE` | `done` | Earcon cue played when subagent mode is `cue` (`info`, `success`, `warn`, `error`, `prompt`, `done`) |

### Text-to-speech (TTS)

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_TTS_BACKEND` | `auto` | `auto`, `pocket-tts`, `kokoro`, `http`, or `say` |
| `REX_VOICE_IDLE_TIMEOUT_MS` | `180000` | Idle unload timeout for local TTS workers in ms |
| `REX_VOICE_DEFAULT_VOICE` | agent map | Override default voice across all agents (`claude`: `alba`, `codex`: `marius`, `pi`: `fantine`, `agy`: `cosette`) |
| `REX_VOICE_POCKET_TTS_BIN` | auto | Custom binary/command for Pocket TTS |
| `REX_VOICE_POCKET_TTS_PORT` | `47822` | Local port for `pocket-tts serve` |
| `REX_VOICE_KOKORO_BIN` | auto | Custom binary/command for Kokoro |
| `REX_VOICE_KOKORO_PORT` | `47823` | Local port for Kokoro |
| `REX_VOICE_TTS_HTTP_URL` | unset | OpenAI-compatible `/v1/audio/speech` base URL |
| `REX_VOICE_TTS_HTTP_MODEL` | `kokoro` | Model name sent to HTTP TTS endpoint |
| `REX_VOICE_TTS_HTTP_API_KEY` | unset | Optional Bearer token for HTTP TTS |
| `REX_VOICE_SAY_VOICE` | system default | macOS `say` voice name |
| `REX_VOICE_SAY_RATE` | system default | macOS `say` words per minute |

### Speech-to-text (STT)

To download a `whisper.cpp` GGML model and automatically set `stt.localModel` in `config.json`:

```bash
./scripts/install-models.sh --whisper-model base.en
```

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_STT_BACKEND` | `auto` | `auto`, `local-whisper`, or `http` |
| `REX_VOICE_STT_IDLE_TIMEOUT_MS` | `180000` | Idle unload timeout for local `whisper-server` in ms |
| `REX_VOICE_STT_LANGUAGE` | auto | Optional ISO-639-1 language hint (for example `en`) |
| `REX_VOICE_STT_HTTP_URL` | unset | OpenAI-compatible `/v1/audio/transcriptions` base URL |
| `REX_VOICE_STT_HTTP_MODEL` | `whisper-1` | Model name for HTTP STT |
| `REX_VOICE_STT_HTTP_API_KEY` | unset | Optional Bearer token for HTTP STT |
| `REX_VOICE_STT_LOCAL_BIN` | auto | Path to `whisper-server` or `whisper-cli` |
| `REX_VOICE_STT_LOCAL_MODEL` | unset | Path to local GGML whisper model file |
| `REX_VOICE_STT_LOCAL_PORT` | `47824` | Local port for `whisper-server` |

### Summarizer (voice-memo rewriting)

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_SUMMARIZE_URL` | unset | OpenAI-compatible base URL (for example `http://127.0.0.1:8000/v1`) |
| `REX_VOICE_SUMMARIZE_MODEL` | unset | Model ID for rewriting technical replies into short spoken memos |
| `REX_VOICE_SUMMARIZE_API_KEY` | unset | Optional Bearer token |
| `REX_VOICE_SUMMARIZE_PROMPT` | built-in | Custom system prompt override |
| `REX_VOICE_SUMMARIZE_TIMEOUT_MS` | `8000` | Request timeout in ms |
| `REX_VOICE_SUMMARIZE_CMD` | unset | Optional shell command for summarizing replies (takes precedence over `REX_VOICE_SUMMARIZE_URL`) |

### Push notifications (`ntfy`)

| Variable | Default | Description |
| --- | --- | --- |
| `REX_VOICE_NTFY_TOPIC` | unset | Private topic name (enables `ntfy` when set) |
| `REX_VOICE_NTFY_SERVER` | `https://ntfy.sh` | Base URL for `ntfy` server |
| `REX_VOICE_NTFY_TOKEN` | unset | Optional access token |
| `REX_VOICE_CLIP_BASE_URL` | unset | Reachable Tailscale or LAN URL for the daemon (for example `http://my-mac.tailnet.ts.net:47821`) |

#### iPhone AirPods setup

1. Subscribe to your private topic in the iOS `ntfy` app.
2. Enable **Settings > Notifications > Announce Notifications > ntfy** and allow Time-Sensitive notifications so spoken alerts duck background music over AirPods.
3. Set `ntfy.clipBaseUrl` (or `REX_VOICE_CLIP_BASE_URL`) to a reachable Tailscale or LAN address and bind `host` appropriately if you want `ntfy` notifications to open audio clips directly and `voice_ask` choice buttons to post replies back to `/prompts/:id/respond`.

## Per-project overrides (`.rex-voice.json`)

You can drop a `.rex-voice.json` file in a repository root (or a nested subdirectory) to override voice settings for that project without changing your global `~/.config/rex-voice/config.json`.

### Discovery and live reload

When a request includes a working directory (`cwd`), `rex-voice` walks upward from `cwd` looking for `.rex-voice.json` and stops at the first one found. The walk stops after checking a directory that contains `.git` (either a directory or a worktree `.git` file), at `$HOME` (never crossing above `$HOME` if `cwd` starts inside it), or at the filesystem root.

Loaded files are cached by path and file modification time (`mtime`), so edits take effect immediately without repeated disk reads. Missing, unreadable, or malformed `.rex-voice.json` files fail open and fall back to global defaults so they never block speech or Stop hooks.

### Precedence

- **Mode:** explicit `forceSpeak` or `priority: "urgent"` > pane override (`REX_BLOCK`) > project `.rex-voice.json` `mode` > global `config.json` `mode`.
- **Voice:** explicit request `voice` > project `agentVoices[agent]` > project `voice` > global `tts.agentVoices[agent]` > global `tts.defaultVoice`.
- **Condense, style, and cue:** explicit request field > project `.rex-voice.json` > default.
- **Subagent mode and cue:** `REX_VOICE_SUBAGENT_MODE` / `REX_VOICE_SUBAGENT_CUE` (or legacy `REX_VOICE_ALLOW_SUBAGENT=1` / `REX_VOICE_ALLOW_WORKER=1`) > project `.rex-voice.json` `subagentMode` / `subagentCue` > global `config.json` `audio.subagentMode` / `audio.subagentCue` > default (`suppress` / `done`).
- **Summarizer:** project `summarize.prompt`, `maxDirectChars`, and `maxSpokenChars` overlay the global summarizer settings.

### Allowed keys

| Key | Type | Description |
| --- | --- | --- |
| `mode` | `"off" \| "on" \| "auto"` | Project default voice mode |
| `voice` | `string` | Project default voice for all agents |
| `agentVoices` | `Record<string, string>` | Per-agent voice overrides for this project |
| `condense` | `"auto" \| "always" \| "never"` | Default speech condensing mode |
| `style` | `"memo" \| "alert" \| "brief" \| "verbatim"` | Default spoken rewrite style |
| `cue` | `"info" \| "success" \| "warn" \| "error" \| "prompt" \| "done"` | Default earcon prepended before speech |
| `subagentMode` | `"suppress" \| "cue" \| "speak"` | How Stop hooks handle subagents and ephemeral workers for this project |
| `subagentCue` | `"info" \| "success" \| "warn" \| "error" \| "prompt" \| "done"` | Earcon played when `subagentMode` is `"cue"` |
| `summarize` | `{ prompt?, maxDirectChars?, maxSpokenChars? }` | Safe summarizer prompt and length overrides |
| `pronunciations` | `Record<string, string>` | Case-insensitive word/token glossary applied before TTS synthesis (leaves `rawText` unchanged) |
| `persistRawText` | `boolean` | Set to `false` to strip `rawText` from archived clips and Stop hook payloads |

### Security boundary

Because `.rex-voice.json` can be committed to shared or untrusted repositories, `rex-voice` enforces a strict allowlist and ignores all execution, network, credential, and storage keys. Keys such as `host`, `port`, `dataDir`, `ntfy`, `tts`, `stt`, `apiKey`, `token`, and `summarize.command` / `summarize.url` / `summarize.model` / `summarize.apiKey` / `summarize.timeoutMs` are never read from project files.

### Example

```json
{
  "mode": "on",
  "voice": "fantine",
  "agentVoices": {
    "claude": "cosette",
    "codex": "marius"
  },
  "condense": "auto",
  "style": "memo",
  "cue": "done",
  "summarize": {
    "prompt": "Summarize in two short sentences focused on test and deploy status.",
    "maxDirectChars": 240,
    "maxSpokenChars": 320
  },
  "pronunciations": {
    "k8s": "Kubernetes",
    "kubectl": "kube control",
    "rex-voice": "rex voice"
  },
  "persistRawText": false
}
```

## Launcher overrides

`bin/rex-voice` honors two environment variables when testing alternate builds:

- `REX_VOICE_GO_BIN`: path to the compiled Go binary (defaults to `<repo>/bin/rex-voice-go`)
- `REX_VOICE_ENTRY`: path to the compiled Node CLI entry point (defaults to `<repo>/dist/cli/index.js`)
