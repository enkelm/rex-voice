PREFIX ?= $(HOME)/.local/bin

.PHONY: help build build-ts build-go build-native install install-models install-hooks uninstall test test-ts test-go test-container ci-local typecheck vet check clean

help:
	@echo "rex-voice targets:"
	@echo "  make install         Install deps, build all components, pre-warm models, and link rex-voice into $(PREFIX)"
	@echo "  make install-models  Pre-download Pocket TTS weights and default agent voices"
	@echo "  make install-hooks   Configure git core.hooksPath -> .githooks (local CI pre-push hook)"
	@echo "  make build           Build TypeScript, Go (if installed), and macOS CoreAudio helper"
	@echo "  make test            Run TypeScript and Go test suites"
	@echo "  make test-container  Run clean-room Docker E2E install + Pocket TTS synthesis test"
	@echo "  make ci-local        Run clean-room local clone of GitHub Actions CI (ubuntu + macOS)"
	@echo "  make check           Run typecheck, go vet, build, and all tests"
	@echo "  make uninstall       Remove $(PREFIX)/rex-voice symlink"
	@echo "  make clean           Remove build outputs (dist/, bin/rex-voice-go, bin/rex-voice-play)"

build: build-ts build-go build-native

build-ts:
	npm run build
	chmod +x bin/rex-voice

build-go:
	bash scripts/build-go.sh

build-native:
	bash scripts/build-native.sh

install:
	bash scripts/install.sh --prefix "$(PREFIX)"

install-models:
	bash scripts/install-models.sh

install-hooks:
	bash scripts/install-hooks.sh

test-container:
	bash scripts/test-container.sh

ci-local:
	bash scripts/ci-local.sh

uninstall:
	@if [ -L "$(PREFIX)/rex-voice" ]; then \
		rm -f "$(PREFIX)/rex-voice"; \
		echo "Removed $(PREFIX)/rex-voice"; \
	else \
		echo "Nothing to remove at $(PREFIX)/rex-voice"; \
	fi

typecheck:
	npm run typecheck

vet:
	@if command -v go >/dev/null 2>&1; then \
		(cd go && go vet ./...); \
	else \
		echo "go not found; skipping go vet"; \
	fi

test-ts:
	npm test

test-go:
	@if command -v go >/dev/null 2>&1; then \
		(cd go && go test -race ./...); \
	else \
		echo "go not found; skipping Go tests"; \
	fi

test: test-ts test-go

check: typecheck vet build test

clean:
	rm -rf dist bin/rex-voice-go bin/rex-voice-play bin/*.tmp*
