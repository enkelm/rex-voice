# Changelog

All notable changes to `rex-voice` are documented in this file.

## v0.2.1

Comprehensive `rex-voice ui` TUI overhaul with flicker-free rendering, a categorized Settings workspace, modal pickers and inputs, live SSE updates, and full layout-invariant test coverage.

### Highlights

- **Flicker-free rendering and proper terminal input.** Replaced full-screen `\x1b[2J` clears with DEC Synchronized Output (`\x1b[?2026h`/`l`), `\x1b[H` + per-line `\x1b[K` overwrites, ANSI/grapheme display-width clamping across all viewports, subtle row highlights preserving color hierarchy, bracketed paste, a stateful escape-sequence tokenizer, and a cursor-editable `TextBuffer`. `Esc` now strictly dismisses overlays, search, and thread drill-down rather than exiting the app.
- **Categorized Settings workspace with progressive disclosure.** Split the flat settings list into five categories (**Routing**, **Voices & TTS**, **Speech-to-Text**, **Summarizer**, and **Alerts (ntfy)**) with a responsive split category rail (`>= 88` cols) or compact sub-tab strip (`< 88` cols), purpose-built controls (switches, segmented selectors, step bars, searchable picker modals, validated text modals), dimmed inactive dependents with reason tags, an anchored bottom description/context Inspector panel, and context-aware `T` voice and earcon previews.
- **Cleaner Inbox chrome, live SSE updates, and help overlay.** Added a live `GET /events` SSE subscription with polling fallback, a dedicated auto-clearing toast bar that never truncates behind key hints, a pending-prompt alert banner and reply modal, an adaptive detail pane with column headers and scroll indicators, and a `?` keyboard shortcuts overlay.

## v0.2.0

Modular cross-harness Stop hook and subagent ingestion architecture with configurable subagent policy (`suppress`, `cue`, or `speak`) across Go, TypeScript, CLI, TUI, Web UI, and `.rex-voice.json`.

### Highlights

- **Per-harness extraction adapters and single-read transcript reader.** Split Stop hook extraction into a registry of harness adapters (`agy-stop`, `claude-stop`, `codex-stop`, `pi-stop`) backed by a cached `TranscriptReader` in both Go (`go/internal/hooks/`) and TypeScript (`src/hooks/`).
- **Substantive subagent report extraction and accurate detection.** Antigravity subagent turns extract current-turn `send_message` reports (upgrading lazily to sibling `transcript_full.jsonl` when `transcript.jsonl` truncates `args.Message`) instead of lukewarm final stubs; Claude Code detects `SubagentStop` and `isSidechain: true` transcripts; Codex detects `session_meta.payload.source.subagent` without false positives on manual CLI forks; Pi allows interactive `/fork` sessions and includes `cwd` in its extension hook payload.
- **Configurable subagent policy and cue.** Added `audio.subagentMode` (`suppress` | `cue` | `speak`, default `suppress`) and `audio.subagentCue` (default `done`) across `config.json`, per-project `.rex-voice.json`, `REX_VOICE_SUBAGENT_MODE` / `REX_VOICE_SUBAGENT_CUE`, `rex-voice config set-subagent`, `PATCH /config`, `rex-voice ui`, and the Web UI. Precedence is env override > project `.rex-voice.json` > global `config.json` > default.

## v0.1.3

macOS background audio ducking during local speech playback and a `rex-voice daemon restart` CLI subcommand across both the Go and TypeScript runtimes.

### Highlights

- **Duck other macOS apps while speaking locally.** Added `--duck <0.0-1.0>` to `native/rex-voice-play.swift` using CoreAudio's `AudioDeviceDuck` on the active output device, smoothly ramping other apps down before speech starts and restoring them afterward (without activating the microphone or switching Bluetooth AirPods to HFP). Applied only to local desktop playback, never Rex Speaker remote streaming.
- **Configurable ducking toggle and level.** Added `audio.duckOtherAudio` (default `true`, env `REX_VOICE_DUCK_OTHER_AUDIO`) and `audio.duckLevel` (default `0.25`, env `REX_VOICE_DUCK_LEVEL`) across Go and TypeScript config loaders, `/config` updates, the interactive TUI (`rex-voice ui`), and the Web UI.
- **Daemon restart CLI command.** Added `rex-voice daemon restart` in both the Go and TypeScript CLIs, shutting down any running daemon, waiting for the old PID to exit, and launching a fresh daemon cleanly.

## v0.1.2

Stop hook fixes across both the Go and TypeScript runtimes for payload workspace resolution, subagent suppression, and persistent or taken-over `rex-agents` sessions.

### Highlights

- **Allow persistent and taken-over `rex-agents` sessions to speak.** Updated `IsWorkerPaneEnv` / `isWorkerPane` so `REX_AGENT_LIFECYCLE=persistent` sessions and panes claimed via `rex-agents takeover` (`taken_over` state marker) speak normally via Stop hooks, while ephemeral background workers stay quiet unless `REX_VOICE_ALLOW_WORKER=1` is set. Unified `stop-hook.ts` and `rex-probe.ts` to share a single worker-pane check.
- **Resolve Stop hook workspace from payload.** Reads `cwd`, `workingDirectory`, or `workspacePaths[0]` from the hook JSON payload before falling back to the hook process working directory, so per-project `.rex-voice.json` configs apply even when hooks run from an agent config directory.
- **Suppress subagent Stop hooks by default.** Detects subagent turns from explicit payload fields (`SubagentStop`, `isSubagent`, `parentConversationId`, `agentId`, etc.) and Antigravity subagent dispatch transcripts (`SYSTEM_MESSAGE` with `[Message]` + `sender=` and no `USER_INPUT`), with `REX_VOICE_ALLOW_SUBAGENT=1` or `REX_VOICE_ALLOW_WORKER=1` to opt in.

## v0.1.1

Per-project `.rex-voice.json` configuration overrides with parity across both the Go and TypeScript runtimes.

### Highlights

- **Per-project `.rex-voice.json` discovery and caching.** Walks upward from `cwd` and stops at the first `.rex-voice.json` found, `.git` (directory or worktree file), `$HOME`, or filesystem root. Caches parsed configs by file path and `mtime` so edits apply immediately without repeated disk reads, and fails open on missing or malformed files.
- **Strict security allowlist.** Accepts only safe, non-executing keys (`mode`, `voice`, `agentVoices`, `condense`, `style`, `cue`, `summarize.prompt` / `maxDirectChars` / `maxSpokenChars`, `pronunciations`, and `persistRawText`). Execution, network, credential, and storage keys are ignored.
- **Full precedence and runtime wiring.** Applies project overrides consistently across `/speak`, playback queue draining, `voice_cue` / `/cue`, `voice_read` / `/read`, `voice_ask` / `/ask`, and all `Stop` hooks (`agy-stop`, `claude-stop`, `codex-stop`, `pi-stop`).
- **Pronunciation glossary and raw-text privacy.** Applies case-insensitive, token-bounded, longest-key-first pronunciation replacements right before TTS synthesis (for both single text and multi-segment clips) while keeping `rawText` unchanged, and strips `rawText` from archived clips and Stop hook payloads when `persistRawText` is `false`.

## v0.1.0

Initial public release.

### Highlights

- **Local voice daemon and clip archive.** Serializes speech from parallel coding agents (`claude`, `codex`, `pi`, `agy`), archives audio and metadata on disk, and serves an HTTP API, live SSE stream, mobile replay page, and private RSS podcast feed (`/feed.xml`).
- **Dual runtime with unified launcher.** Ships both a fast Go daemon/CLI backed by SQLite (`go/` -> `bin/rex-voice-go`, with automatic migration from `clips.json`) and a TypeScript/Node runtime powering the interactive Voice Inbox TUI (`rex-voice ui`), unified behind `bin/rex-voice`.
- **Zero-MB idle TTS and STT.** Lazily spawns local `pocket-tts serve` and `whisper-server` workers on demand and unloads them after an idle timeout. Supports Kokoro, OpenAI-compatible HTTP TTS/STT endpoints, and macOS `say`.
- **Presence-aware single-sink routing.** Routes audio in `auto` mode across Rex Speaker (remote iOS/iPadOS streaming), local CoreAudio speakers (via `native/rex-voice-play.swift`), and `unheard` archive plus `ntfy` mobile push. Detects screen lock, clamshell/display sleep, HID idle time, and active microphone use.
- **Priority queue, coalescing, cues, briefings, read-aloud, and prompts.** Supports `ambient`/`normal`/`high`/`urgent` priorities, `replaceKey` coalescing, `ttlMs` expiry, procedural earcons (`voice_cue`), unheard catchup briefings (`voice_briefing`), chunked long-form read-aloud (`voice_read`), and two-way spoken prompts with `ntfy` choice buttons (`voice_ask`).
- **Agent and Rex integrations.** Provides a stdio MCP server (`rex-voice mcp`), deterministic `Stop` hooks (`agy-stop`, `claude-stop`, `codex-stop`, `pi-stop`), a Pi extension (`integrations/pi-extension/rex-voice.ts`), and a Rex Voice Inbox floater (`integrations/rex-floater/init.lua`).
- **Reproducible setup.** Adds `./scripts/install.sh`, `./scripts/install-models.sh` (Pocket TTS + optional `whisper.cpp` model pre-warming), `./scripts/test-container.sh`, `Makefile`, atomic Go and Swift build scripts, CI workflow, and split documentation under `docs/`.
