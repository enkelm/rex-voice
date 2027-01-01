# Contributing

Thanks for helping improve `rex-voice`.

## Repository layout

- `bin/rex-voice`: POSIX launcher that delegates to `bin/rex-voice-go` when compiled and falls back to Node (`dist/cli/index.js`) for `ui` or Go-less installs.
- `go/`: Go daemon, SQLite clip store, MCP server, Stop hook runner, TTS/STT managers, and CLI.
- `src/`: TypeScript daemon, CLI, library exports, and interactive Voice Inbox TUI (`src/cli/tui.ts`).
- `native/rex-voice-play.swift`: macOS CoreAudio playback and desktop presence helper (`bin/rex-voice-play`).
- `integrations/`: Pi extension (`pi-extension/`) and Rex floater config (`rex-floater/`).
- `scripts/`: Build and install scripts (`install.sh`, `build-go.sh`, `build-native.sh`).
- `docs/`: Architecture, configuration, integration, and API guides.

## Local development

Prerequisites: Node.js 22+, Go 1.26+ (for Go daemon/CLI changes), and Xcode Command Line Tools on macOS (for Swift changes).

```bash
npm ci
make check
```

Useful targets:

```bash
make build          # build TypeScript, Go, and native macOS helper
make test           # run TypeScript and Go test suites
make test-container # run clean-room Docker E2E install + Pocket TTS test
make ci-local       # run clean-room local clone of GitHub Actions CI (ubuntu + macOS)
make install-hooks  # enable the .githooks/pre-push local CI gate
make typecheck      # tsc --noEmit
make vet            # go vet ./...
make clean          # remove build artifacts
```

## Parity between Go and TypeScript

Both `go/` and `src/` implement the daemon HTTP API, MCP server, Stop hooks, and CLI flags. Keep API contracts, config keys, and CLI flags in sync across both runtimes, and add tests in both `src/**/*.test.ts` and `go/internal/**/*_test.go` when changing shared behavior.

## Pull request checklist

1. Run `make check` and confirm all TypeScript and Go tests pass.
2. Keep tests portable: never require host-specific devices (such as `"Rex Speaker"`), local dotfiles, or live network access.
3. Update `docs/` when adding or changing flags, env vars, MCP tools, or HTTP endpoints.
4. Keep commits focused and descriptive.
