# Changelog

All notable changes to `rex-voice` are documented in this file.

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
