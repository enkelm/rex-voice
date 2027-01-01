# rex-voice

Local voice daemon, stdio MCP server, `Stop` hooks, and replayable audio archive for Rex-hosted coding agents (`claude`, `codex`, `pi`, `agy`).

`rex-voice` spawns local TTS and STT workers on demand and shuts them down after an idle timeout so idle model RAM stays at 0 MB. Every clip is saved to disk with metadata, queued so parallel agents do not talk over each other, and routed to Rex Speaker, local CoreAudio output, or mobile `ntfy` push based on live presence.

## Requirements

- Node.js 22+ (required for CLI tooling and the interactive `rex-voice ui` inbox)
- Go 1.26+ (optional, recommended for the compiled daemon, CLI, hooks, and SQLite clip store; falls back to Node.js when absent)
- macOS Xcode Command Line Tools (`swiftc`) for direct CoreAudio device targeting (`bin/rex-voice-play`); falls back to `afplay` on macOS or `ffplay` elsewhere
- Optional TTS: `uv` (`uvx --with 'tokenizers<1' pocket-tts serve`), Kokoro, an OpenAI-compatible `/v1/audio/speech` server, or macOS `say`
- Optional STT: local `whisper-server` (`whisper.cpp`) or an OpenAI-compatible `/v1/audio/transcriptions` server

## Quick start

Clone the repository and run the installer. It installs dependencies, compiles TypeScript, Go (if installed), and the macOS CoreAudio helper (if on macOS with `swiftc`), links `rex-voice` into `~/.local/bin`, creates a default config file if none exists, and pre-warms Pocket TTS weights and default agent voices when `uvx` is available.

```bash
git clone https://github.com/enkelm/rex-voice.git
cd rex-voice
./scripts/install.sh
```

Useful installer flags:

```bash
./scripts/install.sh --install-uv                 # also install uv if missing so Pocket TTS pre-warms
./scripts/install.sh --skip-models                # build and link only; download models lazily on first speak
./scripts/install.sh --whisper-model base.en      # also download a local whisper.cpp GGML model for STT
./scripts/install-models.sh                       # run the model download step standalone at any time
```

Or use `make`:

```bash
make install                 # defaults to PREFIX=~/.local/bin
make install PREFIX=/usr/local/bin
make install-models          # pre-download Pocket TTS weights and voices
```

If `~/.local/bin` is not on your `PATH`, add it to your shell profile:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Start the daemon and play a test clip:

```bash
rex-voice daemon start
rex-voice say "rex-voice is ready."
rex-voice status
```

On macOS, verify CoreAudio output devices:

```bash
./bin/rex-voice-play --list-devices
```

## Connect your agents

### MCP server

Add `rex-voice` to your agent MCP configuration (Antigravity, Claude Code, Codex, or Pi):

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

### Stop hooks

Wire `rex-voice hook <agent>-stop` into your agent `Stop` hook so turns are condensed and spoken automatically. The command always exits `0` and skips `rex-agents` background workers.

- Antigravity (`hooks.json`): `rex-voice hook agy-stop`
- Claude Code (`~/.claude/settings.json`): `rex-voice hook claude-stop`
- Codex (`~/.codex/hooks.json`): `rex-voice hook codex-stop`
- Pi: copy `integrations/pi-extension/rex-voice.ts` to `~/.pi/agent/extensions/`

Run `rex-voice setup` at any time to print copy-pasteable hook snippets. For complete agent configs and Rex floater keybindings, see [docs/integrations.md](docs/integrations.md).

## Optional setup

Configure mobile push notifications, an LLM voice-memo summarizer, or speech-to-text:

```bash
# Push unheard clips and interactive prompts to iOS/Android via ntfy
rex-voice config set-ntfy my-private-rex-voice-topic

# Rewrite technical replies into short spoken memos via an OpenAI-compatible server
rex-voice config set-summarizer http://127.0.0.1:8000/v1 --model qwen3-8b

# Transcribe audio via an OpenAI-compatible STT endpoint
rex-voice config set-stt http://127.0.0.1:8000/v1 --model whisper-1 --language en
```

You can also add a `.rex-voice.json` file to any repository to set per-project mode, voices, earcon cues, pronunciation glossaries, safe summarizer prompts, or `persistRawText: false`. See [docs/configuration.md](docs/configuration.md) for the allowlist and precedence rules.

## Everyday commands

```bash
rex-voice say "Build finished."
rex-voice cue done
rex-voice briefing --limit 10
rex-voice read README.md --summary
rex-voice ask "Deploy to production?" --choices "Ship,Hold"
rex-voice replay
rex-voice stop
rex-voice mode auto          # off | on | auto (add --pane to scope to REX_BLOCK)
rex-voice ui                 # interactive Voice Inbox TUI
rex-voice daemon status      # start | stop | restart | status | run
```

## Documentation

| Guide | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Routing rules, 0 MB idle workers, Go + Node + Swift runtime split, queue behavior |
| [docs/configuration.md](docs/configuration.md) | `config.json`, environment variables, TTS/STT backends, summarizer, and `ntfy` setup |
| [docs/integrations.md](docs/integrations.md) | MCP tools, Stop hook configs, Pi extension, and Rex floater / quick actions |
| [docs/cli-and-api.md](docs/cli-and-api.md) | Complete CLI flags, TUI keybindings, HTTP API endpoints, SSE events, and RSS feed |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow, build targets, and testing |
| [CHANGELOG.md](CHANGELOG.md) | Release history |

## License

MIT
