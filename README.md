# rex-voice

Local voice output daemon, stdio MCP server, `Stop` hooks, and replayable clip archive for Rex-hosted coding agents (`claude`, `codex`, `pi`, `agy`) and Pi Roam.

`rex-voice` keeps idle TTS model memory at 0 MB by spawning local neural TTS on demand and terminating the worker after an idle timeout. Every spoken reply is archived to disk with metadata, queued strictly FIFO so parallel agents never talk over each other, and routed automatically to the right speaker or mobile alert path.

## Architecture

```
  claude / codex / pi / agy                 Pi Roam plugin
   │  MCP: voice_reply / voice_control        │  POST /speak (autoplay: false)
   │  Hook: rex-voice hook <agent>-stop       │  GET /clips/:id/audio (Range 206)
   └──────────────────┬───────────────────────┘
                      ▼
        ┌───────────────────────────────────┐
        │   rex-voice daemon (127.0.0.1)    │
        │   • FIFO single-playback queue    │
        │   • Persistent clip archive       │
        │   • On-demand TTS idle-unloader   │
        │   • Mode policy & worker filter   │
        └────────┬──────────────┬───────────┘
                 │              │
      on-demand  ▼              ▼  single-sink routing
  ┌───────────────────┐  ┌─────────────────────────────────────┐
  │ Local TTS worker  │  │ 1. Rex Speaker (remote iOS/iPadOS)  │
  │ • Pocket TTS      │  │ 2. Local CoreAudio (mixes w/ music) │
  │ • OpenAI HTTP TTS │  │ 3. Unheard archive + ntfy.sh push   │
  │ • macOS say       │  │    (ducks Spotify via iOS AirPods)  │
  │ (0 MB when idle)  │  └─────────────────────────────────────┘
  └───────────────────┘
```

## Key capabilities

- **0 MB idle model RAM.** Spawns `pocket-tts serve` on the first clip, keeps it warm across turns (~131 ms warm synthesis on Apple Silicon, ~13.7x real-time on CPU), and terminates the process group after 3 minutes of silence. Falls back automatically to OpenAI-compatible HTTP TTS or macOS `say`.
- **Non-overlapping FIFO queue and clip archive.** Concurrent agents wait their turn instead of talking over each other. Every clip saves its WAV audio and metadata (`agent`, `sessionId`, `blockId`, `cwd`, `durationMs`, `text`, `status`) under `~/.local/share/rex-voice/` for instant replay with zero re-synthesis.
- **Native macOS CoreAudio routing.** Ships a small Swift CoreAudio helper (`native/rex-voice-play.swift` -> `bin/rex-voice-play`) that targets `"Rex Speaker"` directly via `AVAudioEngine` when a remote Rex client is streaming, without changing your macOS system output device. Spotify and local apps keep playing uninterrupted.
- **Deterministic `Stop` hooks + optional MCP override.** Policy (`off`, `on`, `auto`) and `rex-agents` worker suppression live in the daemon, not in LLM prompts. `Stop` hooks condense markdown replies into clean spoken prose and skip turns where `voice_reply` already ran.
- **Spotify-friendly iPhone walk-around alerts via `ntfy`.** When you are away from your Mac with your iPhone locked and Spotify playing in AirPods, `rex-voice` archives the clip as `unheard` and sends a high-priority `ntfy` push notification. With iOS **Settings > Notifications > Announce Notifications** enabled for `ntfy`, iOS ducks Spotify, reads the summary into your AirPods while locked, and restores Spotify to 100%.
- **Replay anywhere.** Interactive terminal Voice Inbox TUI (`rex-voice ui`, built for a Rex floater), CLI commands (`replay`, `stop`, `mute`, `catchup`), HTTP `Range` (`206 Partial Content`) audio streaming, a mobile-friendly replay page at `GET /` using `navigator.audioSession.type = "transient"`, and a Pi Roam plugin under `integrations/pi-roam/`.

## Requirements

- Node.js 22+
- macOS with Xcode Command Line Tools (`swiftc`) for `bin/rex-voice-play` CoreAudio device targeting (falls back to `afplay` / `ffplay` elsewhere)
- Optional local neural TTS: `uv` (`uvx --with tokenizers<1 pocket-tts serve`) or any OpenAI-compatible `/v1/audio/speech` server such as Kokoro-FastAPI

## Install and build

```bash
git clone https://github.com/enkelm/rex-voice.git
cd rex-voice
npm install
npm run build:all
npm test
```

Verify the native CoreAudio device list on macOS:

```bash
./bin/rex-voice-play --list-devices
```

Link `dist/cli/index.js` onto your `PATH` as `rex-voice` (or run `npm link`).

## CLI usage

```bash
rex-voice say "Build finished with zero warnings."
rex-voice say --voice marius "Deploy complete."
rex-voice replay                 # replay the latest clip from cache
rex-voice stop                   # stop current speech and clear waiting queue
rex-voice mute                   # archive clips silently as unheard
rex-voice unmute
rex-voice mode auto              # off | on | auto (add --pane to scope to REX_BLOCK)
rex-voice catchup                # replay all unheard clips in order
rex-voice ls --limit 10
rex-voice status --json
rex-voice ui                     # open the interactive Voice Inbox TUI
rex-voice daemon status          # start | stop | status | run
```

## Configure `ntfy` for locked iPhone AirPods alerts

```bash
rex-voice config set-ntfy my-private-rex-voice-topic
# Or point at your own self-hosted ntfy server:
rex-voice config set-ntfy my-topic --server https://ntfy.example.com
```

On iPhone, subscribe to that topic in the `ntfy` app and turn on **Settings > Notifications > Announce Notifications > ntfy** with Time-Sensitive notifications enabled.

## Agent integrations

### MCP server

Add `rex-voice` to your agent's MCP config (Antigravity, Pi, Claude Code, Codex):

```json
{
  "mcpServers": {
    "rex-voice": {
      "command": "rex-voice",
      "args": ["mcp"]
    }
  }
}
```

Tools exposed:

- `voice_reply({ text, voice?, priority?, autoplay? })` speaks and archives a reply, marking the turn spoken so the `Stop` hook will not repeat it.
- `voice_control({ action, clipId?, mode?, limit? })` runs `replay`, `stop`, `skip`, `mute`, `unmute`, `mode`, `status`, `list`, or `catchup`.

### Deterministic `Stop` hooks

Wire `rex-voice hook <agent>-stop` into your harness `Stop` hooks. The command always exits `0`, suppresses `rex-agents` background workers automatically, extracts `<spoken>...</spoken>` blocks when present, and otherwise condenses markdown and code fences into short spoken prose.

- **Antigravity (`hooks.json`):** `rex-voice hook agy-stop`
- **Claude Code (`settings.json`):** `rex-voice hook claude-stop`
- **Codex (`hooks.json`):** `rex-voice hook codex-stop`
- **Pi:** copy `integrations/pi-extension/rex-voice.ts` into `~/.pi/agent/extensions/`

### Rex floater

Copy `integrations/rex-floater/init.lua` into `~/.config/rex/floaters/voice/init.lua` to toggle the Voice Inbox & Settings floater inside Rex (`ctrl+shift+v` by default). Inside the inbox:
- `1`/`2` or `Tab` switches between **Inbox** and **Settings** (live mode, desktop presence, CoreAudio output device, TTS engine/voices, and live `llama-swap` summarizer model picker)
- `h`/`p`/`a`/`u`/`t`/`/` filters by host, project, agent/CLI, unheard status, **Timeline vs Threads** view, and live search (`x` resets filters)
- `j`/`k` move, `Enter` replays (or opens a thread), `v` toggles spoken memo vs original text, `r` replays latest, `s` stops, `m` mutes, `o` cycles global mode, `P` cycles pane mode, `c` catches up unheard clips, `g` focuses the originating Rex pane, and `q` closes.

### Pi Roam plugin

`integrations/pi-roam/` provides the `rex.voice` Pi Roam plugin with a switched `voice_reply` tool and authenticated HTTP routes that proxy `Range`-capable clip audio and an inline HTML5 player over Tailscale:

```bash
pi-roam --pi personal plugin install ./integrations/pi-roam --yes
```

## HTTP API

The local daemon listens on `127.0.0.1:47821` (configurable via `REX_VOICE_PORT` or `~/.config/rex-voice/config.json`):

- `GET /health` daemon status, active mode, queue depth, Rex Speaker state, and live TTS worker RSS
- `POST /speak` synthesize, archive, and queue/route a clip
- `GET /clips` list archived clips (`?limit=&status=&agent=&sessionId=`)
- `GET /clips/:id/audio` stream archived audio with HTTP `Range` (`206 Partial Content`)
- `POST /playback/{replay,stop,skip,mute,unmute,mode,catchup}` playback controls
- `GET /` minimalist dark mobile replay page using `navigator.audioSession.type = "transient"`

## Configuration

Settings load from `~/.config/rex-voice/config.json` (or `REX_VOICE_CONFIG`) with environment variable overrides:

- `REX_VOICE_MODE` (`auto` | `on` | `off`)
- `REX_VOICE_TTS_BACKEND` (`auto` | `pocket-tts` | `http` | `say`)
- `REX_VOICE_IDLE_TIMEOUT_MS` (default `180000`)
- `REX_VOICE_PORT` (default `47821`)
- `REX_VOICE_NTFY_TOPIC`, `REX_VOICE_NTFY_SERVER`, `REX_VOICE_NTFY_TOKEN`
- `REX_VOICE_SUMMARIZE_URL`, `REX_VOICE_SUMMARIZE_MODEL`, `REX_VOICE_SUMMARIZE_API_KEY`, `REX_VOICE_SUMMARIZE_TIMEOUT_MS` OpenAI-compatible LLM endpoint (e.g. `llama-swap` on `http://127.0.0.1:8000/v1`) to rewrite technical replies into clean spoken voice memos without reading out filenames, IDs, or code
- `REX_VOICE_SUMMARIZE_CMD` optional shell command for summarizing replies (takes precedence over `REX_VOICE_SUMMARIZE_URL`)

## License

MIT
