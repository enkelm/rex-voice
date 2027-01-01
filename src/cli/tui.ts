import type { VoiceDaemonClient } from "../daemon/client.js";
import { TERM } from "./tui/ansi.js";
import { TuiController } from "./tui/controller.js";
import { KeyParser } from "./tui/input.js";
import { serializeFrame } from "./tui/screen.js";
import { startSseSubscription, type SseSubscriptionHandle } from "./tui/sse.js";

export interface RunVoiceTuiOptions {
  refreshIntervalMs?: number;
}

export async function runVoiceTui(
  client: VoiceDaemonClient,
  opts: RunVoiceTuiOptions = {},
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("rex-voice ui requires an interactive TTY");
  }

  await new Promise<void>((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = stdin.isRaw;
    const keyParser = new KeyParser();

    let closed = false;
    let renderScheduled = false;
    let pollTimer: NodeJS.Timeout | undefined;
    let sseRefreshTimer: NodeJS.Timeout | undefined;
    let sseHandle: SseSubscriptionHandle | undefined;
    let keyQueue: Promise<void> = Promise.resolve();

    const renderNow = () => {
      if (closed) return;
      renderScheduled = false;
      const cols = Math.max(46, stdout.columns || 88);
      const rows = Math.max(14, stdout.rows || 26);
      const lines = controller.renderLines(cols, rows);
      stdout.write(serializeFrame(lines, cols, rows));
    };

    const scheduleRender = () => {
      if (closed || renderScheduled) return;
      renderScheduled = true;
      queueMicrotask(renderNow);
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
      sseHandle?.stop();
      controller.dispose();
      stdin.off("data", onData);
      stdout.off("resize", onResize);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (stdin.isTTY) {
        try {
          stdin.setRawMode(Boolean(wasRaw));
        } catch {
          // Ignore raw mode restore errors.
        }
      }
      stdin.pause();
      stdout.write(`${TERM.bracketedPasteOff}${TERM.showCursor}${TERM.altScreenOff}`);
      resolve();
    };

    const controller = new TuiController({
      client,
      currentPaneId: process.env.REX_BLOCK?.trim() || undefined,
      onRender: scheduleRender,
      onQuit: cleanup,
    });

    const onResize = () => renderNow();
    const onSignal = () => cleanup();

    const onData = (chunk: Buffer | string) => {
      if (closed) return;
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const events = keyParser.feed(str);
      if (events.length === 0) return;

      keyQueue = keyQueue
        .then(async () => {
          for (const ev of events) {
            if (closed) break;
            await controller.handleKey(ev);
          }
        })
        .catch(() => {
          // Prevent unhandled rejection from stalling future key events.
        });
    };

    const scheduleSseRefresh = () => {
      if (closed || sseRefreshTimer) return;
      sseRefreshTimer = setTimeout(() => {
        sseRefreshTimer = undefined;
        if (!closed) {
          void controller.refresh({ silent: true });
        }
      }, 120);
      sseRefreshTimer.unref();
    };

    stdout.write(`${TERM.altScreenOn}${TERM.hideCursor}${TERM.bracketedPasteOn}`);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdout.on("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    // Subscribe to live daemon SSE stream with graceful fallback to polling.
    sseHandle = startSseSubscription({
      url: `${client.baseUrl}/events`,
      onStatusChange: (connected) => {
        controller.setSseConnected(connected);
      },
      onEvent: (event) => {
        const needsRefresh = controller.applySseEvent(event);
        if (needsRefresh) {
          scheduleSseRefresh();
        }
      },
    });

    const baseInterval = opts.refreshIntervalMs ?? 2500;
    let lastPollAt = Date.now();
    pollTimer = setInterval(() => {
      if (closed || controller.isInputLocked()) return;
      const now = Date.now();
      // When SSE is connected, relax fallback poll cadence to 15s; otherwise use baseInterval.
      const effectiveInterval = controller.sseConnected ? Math.max(15_000, baseInterval) : baseInterval;
      if (now - lastPollAt >= effectiveInterval) {
        lastPollAt = now;
        void controller.refresh({ silent: true });
      }
    }, Math.min(1000, baseInterval));
    pollTimer.unref();

    // Render initial shell immediately and kick off initial data fetch.
    renderNow();
    void controller.refresh();
  });
}
