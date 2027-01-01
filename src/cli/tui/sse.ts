import type { VoiceEvent } from "../../types.js";

export interface SseSubscriptionOptions {
  url: string;
  onEvent: (event: VoiceEvent) => void;
  onStatusChange?: (connected: boolean) => void;
}

export interface SseSubscriptionHandle {
  stop(): void;
}

const BACKOFF_STEPS_MS = [1000, 2000, 5000, 10000] as const;

/**
 * Lightweight zero-dependency SSE client for daemon `GET /events` using Node 22 fetch().
 * Gracefully reconnects with backoff and leaves fallback polling intact if disconnected.
 */
export function startSseSubscription(opts: SseSubscriptionOptions): SseSubscriptionHandle {
  let stopped = false;
  let connected = false;
  let attempt = 0;
  let abortController: AbortController | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;

  const setConnected = (next: boolean) => {
    if (connected === next) return;
    connected = next;
    opts.onStatusChange?.(next);
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    setConnected(false);
    const delay = BACKOFF_STEPS_MS[Math.min(attempt, BACKOFF_STEPS_MS.length - 1)] ?? 5000;
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    reconnectTimer.unref();
  };

  const dispatchFrame = (rawFrame: string) => {
    const lines = rawFrame.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as VoiceEvent;
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        opts.onEvent(parsed);
      }
    } catch {
      // Ignore malformed SSE payload.
    }
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    abortController = new AbortController();
    try {
      const res = await fetch(opts.url, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        signal: abortController.signal,
      });
      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }

      attempt = 0;
      setConnected(true);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx >= 0) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          dispatchFrame(frame);
          sepIdx = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // Connection closed, aborted, or daemon unreachable.
    } finally {
      abortController = null;
      if (!stopped) {
        scheduleReconnect();
      }
    }
  };

  void connect();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (abortController) {
        abortController.abort();
        abortController = null;
      }
      setConnected(false);
    },
  };
}
