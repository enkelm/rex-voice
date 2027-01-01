# Architecture

`rex-voice` runs a single local daemon on `127.0.0.1:47821` that owns audio serialization, clip storage, presence detection, and on-demand speech workers.

```
  claude / codex / pi / agy
   │  MCP: voice_reply, voice_cue, voice_briefing, voice_ask, voice_read, voice_control
   │  Hook: rex-voice hook <agent>-stop
   └──────────────────┬───────────────────────┐
                      ▼                       │
        ┌───────────────────────────────────┐ │
        │   rex-voice daemon (127.0.0.1)    │◄┘  CLI / TUI / Web UI / HTTP API / SSE
        │   • Priority queue + coalescing   │
        │   • Persistent clip archive       │
        │   • On-demand TTS & STT workers   │
        │   • Prompts, cues, briefings      │
        └────────┬──────────────┬───────────┘
                 │              │
      on-demand  ▼              ▼  single-sink routing
  ┌───────────────────┐  ┌─────────────────────────────────────┐
  │ Local TTS / STT   │  │ 1. Rex Speaker (remote iOS/iPadOS)  │
  │ • Pocket TTS      │  │ 2. Local CoreAudio (ducks other apps)│
  │ • Kokoro / HTTP   │  │ 3. Unheard archive + ntfy.sh push   │
  │ • macOS say       │  │    (ducks Spotify via iOS AirPods)  │
  │ • whisper.cpp/HTTP│  └─────────────────────────────────────┘
  └───────────────────┘
```

## Runtime components

The repository builds three small components coordinated by the `bin/rex-voice` launcher:

1. **Go daemon and CLI (`go/` -> `bin/rex-voice-go`).** Handles `daemon`, `mcp`, `hook`, and all non-TUI CLI commands with fast startup and a SQLite clip store (`clips.db`, with automatic one-time migration from legacy `clips.json`).
2. **TypeScript runtime and TUI (`src/` -> `dist/`).** Powers the interactive Voice Inbox TUI (`rex-voice ui`), exports the Node library (`dist/index.js`), and serves as a full fallback daemon/CLI when Go is not installed.
3. **macOS CoreAudio helper (`native/rex-voice-play.swift` -> `bin/rex-voice-play`).** Targets `"Rex Speaker"` or any named CoreAudio output device through `AVAudioEngine` without changing the macOS system output device, ducks other apps' audio on the active output device during local speech playback, and reports active microphone state and desktop display presence.

## Single-sink routing

In `auto` mode, each spoken clip resolves to one destination in strict priority order:

1. **Rex Speaker.** If a remote Rex iOS or iPadOS client is actively streaming audio, playback routes directly to the `"Rex Speaker"` CoreAudio device.
2. **Local desktop speakers.** If no Rex client is streaming and macOS desktop presence is active (console unlocked, display awake, within idle threshold, and no microphone currently in use), playback routes to the local output device.
3. **Unheard archive plus `ntfy` push.** When the Mac is locked, asleep, idle, or holding an active microphone (for example during a call or voice recording), the clip is archived as `unheard` and, if configured, pushed via `ntfy` without interrupting local audio.

Modes can be set globally (`off`, `on`, `auto`) or scoped to a single Rex pane (`REX_BLOCK`) via `rex-voice mode <mode> --pane`.

## Zero-MB idle workers

Both TTS and STT workers start lazily on the first request and stay warm across back-to-back turns:

- **TTS:** Spawns `pocket-tts serve` on first synthesis (~131 ms warm synthesis on Apple Silicon), then shuts down the worker process group after `idleTimeoutMs` (default 3 minutes). Falls back to Kokoro, OpenAI-compatible HTTP TTS, or macOS `say`.
- **STT:** Spawns local `whisper-server` (`whisper.cpp`) on first transcription and terminates it after `stt.idleTimeoutMs` (default 3 minutes), or forwards audio to an OpenAI-compatible `/v1/audio/transcriptions` endpoint.

## Queueing, coalescing, and expiry

Parallel agents share a single playback queue so clips never talk over each other:

- **Priorities:** `ambient`, `normal`, `high` (placed at the front of the queue), and `urgent` (preempts active speech).
- **Coalescing:** Passing `replaceKey` replaces any queued clip with the same key in place instead of piling up stale progress updates.
- **Expiry:** Passing `ttlMs` drops queued clips that wait longer than their deadline directly into `unheard`.
- **Earcons and multi-voice segments:** `cue` prepends a procedural earcon (`info`, `success`, `warn`, `error`, `prompt`, `done`) without waiting on TTS, and `segments` concatenates multi-voice turns into one archived WAV file.
- **Deduplication:** `turnKey` prevents a `Stop` hook from repeating a turn that an agent already spoke through the `voice_reply` MCP tool.
