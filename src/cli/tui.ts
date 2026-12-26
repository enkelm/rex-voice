import { spawn } from "node:child_process";
import type { VoiceDaemonClient } from "../daemon/client.js";
import type { ClipRecord, DaemonHealth, VoiceMode } from "../types.js";

const ANSI = {
  altScreenOn: "\x1b[?1049h",
  altScreenOff: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearHome: "\x1b[2J\x1b[H",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
};

const MODE_ORDER: readonly VoiceMode[] = ["auto", "on", "off"];

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return "";
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  if (maxLen <= 1) return singleLine.slice(0, maxLen);
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function wrapText(text: string, width: number, maxLines: number): string[] {
  const safeWidth = Math.max(10, width);
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    if (!word) continue;
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= safeWidth) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.length > 0) {
    const last = lines[maxLines - 1]!;
    if (last.length > safeWidth) {
      lines[maxLines - 1] = truncate(last, safeWidth);
    }
  }
  return lines;
}

function statusIcon(clip: ClipRecord): string {
  switch (clip.status) {
    case "playing":
      return `${ANSI.green}▶${ANSI.reset}`;
    case "unheard":
      return `${ANSI.yellow}●${ANSI.reset}`;
    case "queued":
      return `${ANSI.cyan}◷${ANSI.reset}`;
    case "failed":
      return `${ANSI.red}✗${ANSI.reset}`;
    default:
      return `${ANSI.gray}✓${ANSI.reset}`;
  }
}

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

  let clips: ClipRecord[] = [];
  let health: DaemonHealth | null = null;
  let selectedIndex = 0;
  let scrollOffset = 0;
  let statusNotice = "";
  let closed = false;

  const refresh = async (notice?: string): Promise<void> => {
    try {
      const [h, list] = await Promise.all([client.health(1500), client.listClips({ limit: 100 })]);
      health = h;
      clips = list;
      if (selectedIndex >= clips.length) {
        selectedIndex = Math.max(0, clips.length - 1);
      }
      if (notice !== undefined) statusNotice = notice;
    } catch (err) {
      health = null;
      statusNotice = err instanceof Error ? err.message : "Daemon offline";
    }
    render();
  };

  const render = (): void => {
    if (closed) return;
    const cols = Math.max(40, process.stdout.columns || 80);
    const rows = Math.max(12, process.stdout.rows || 24);
    const out: string[] = [ANSI.clearHome];

    // Header
    const modeLabel = health ? health.mode.toUpperCase() : "OFFLINE";
    const muteLabel = health?.muted ? ` ${ANSI.red}[MUTED]${ANSI.reset}` : "";
    const rexLabel = health?.rexSpeaker.streaming
      ? `${ANSI.green}Rex Speaker: live${ANSI.reset}`
      : `${ANSI.gray}Rex Speaker: idle${ANSI.reset}`;
    const counts = health
      ? `${ANSI.yellow}${health.unheardCount} unheard${ANSI.reset} · ${health.queueLength} queued`
      : `${ANSI.red}daemon unreachable${ANSI.reset}`;

    out.push(
      `${ANSI.bold}${ANSI.cyan} rex-voice${ANSI.reset}  ` +
        `mode:${ANSI.bold}${modeLabel}${ANSI.reset}${muteLabel}  ` +
        `${rexLabel}  ${counts}`,
    );
    out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);

    // Layout budgets: 2 header lines, 5 detail lines, 2 footer lines
    const detailHeight = 5;
    const footerHeight = 2;
    const listHeight = Math.max(3, rows - 2 - detailHeight - footerHeight);

    if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
    if (selectedIndex >= scrollOffset + listHeight) {
      scrollOffset = selectedIndex - listHeight + 1;
    }

    if (clips.length === 0) {
      out.push(`${ANSI.dim}  No voice clips archived yet.${ANSI.reset}`);
      for (let i = 1; i < listHeight; i += 1) out.push("");
    } else {
      for (let row = 0; row < listHeight; row += 1) {
        const idx = scrollOffset + row;
        const clip = clips[idx];
        if (!clip) {
          out.push("");
          continue;
        }
        const isSelected = idx === selectedIndex;
        const age = formatRelativeTime(clip.createdAt).padStart(3, " ");
        const agent = clip.agent.slice(0, 8).padEnd(8, " ");
        const dur = clip.durationMs ? `${(clip.durationMs / 1000).toFixed(1)}s`.padStart(5, " ") : "     ";
        const prefixLen = 2 + 1 + 1 + 3 + 1 + 8 + 1 + 5 + 2;
        const preview = truncate(clip.text, Math.max(10, cols - prefixLen));
        const pointer = isSelected ? "›" : " ";
        const line = `${pointer} ${statusIcon(clip)} ${ANSI.dim}${age}${ANSI.reset} ${ANSI.cyan}${agent}${ANSI.reset} ${ANSI.dim}${dur}${ANSI.reset}  ${preview}`;
        out.push(isSelected ? `${ANSI.inverse}${truncate(stripAnsi(line), cols).padEnd(cols, " ")}${ANSI.reset}` : line);
      }
    }

    // Detail pane
    out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);
    const selected = clips[selectedIndex];
    if (selected) {
      const meta = [
        `id:${selected.id}`,
        `agent:${selected.agent}`,
        selected.voice ? `voice:${selected.voice}` : null,
        selected.sink ? `sink:${selected.sink}` : null,
        selected.blockId ? `pane:${selected.blockId}` : null,
      ]
        .filter(Boolean)
        .join("  ");
      out.push(`${ANSI.dim} ${truncate(meta, cols - 2)}${ANSI.reset}`);
      const wrapped = wrapText(selected.text, cols - 2, detailHeight - 2);
      for (let i = 0; i < detailHeight - 2; i += 1) {
        out.push(` ${wrapped[i] ?? ""}`);
      }
    } else {
      for (let i = 0; i < detailHeight - 1; i += 1) out.push("");
    }

    // Footer
    out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);
    const keys =
      " j/k:move  Enter/Space:replay  r:latest  s:stop  m:mute  o:mode  c:catchup  g:pane  R:refresh  q:quit";
    const footer = statusNotice ? `${keys}  | ${statusNotice}` : keys;
    out.push(`${ANSI.dim}${truncate(footer, cols)}${ANSI.reset}`);

    process.stdout.write(out.join("\n"));
  };

  const focusRexPane = (blockId?: string): void => {
    if (!blockId) {
      statusNotice = "No Rex pane associated with clip";
      render();
      return;
    }
    try {
      const child = spawn("rex", ["focus", blockId], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      statusNotice = `Focused pane ${blockId}`;
    } catch {
      statusNotice = "Failed to invoke rex focus";
    }
    render();
  };

  await new Promise<void>((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;

    let refreshTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (refreshTimer) clearInterval(refreshTimer);
      stdin.off("data", onData);
      process.stdout.off("resize", onResize);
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
      process.stdout.write(`${ANSI.showCursor}${ANSI.altScreenOff}`);
      resolve();
    };

    const onResize = () => render();
    const onSignal = () => cleanup();

    const handleKey = async (input: string) => {
      if (input === "q" || input === "\x03" || input === "\x1b") {
        cleanup();
        return;
      }

      if (input === "j" || input === "\x1b[B") {
        if (clips.length > 0) {
          selectedIndex = Math.min(clips.length - 1, selectedIndex + 1);
          render();
        }
        return;
      }

      if (input === "k" || input === "\x1b[A") {
        if (clips.length > 0) {
          selectedIndex = Math.max(0, selectedIndex - 1);
          render();
        }
        return;
      }

      if (input === "\r" || input === "\n" || input === " ") {
        const selected = clips[selectedIndex];
        if (!selected) return;
        try {
          await client.replay(selected.id);
          await refresh(`Replaying ${selected.id}`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Replay failed";
          render();
        }
        return;
      }

      if (input === "r") {
        try {
          const res = await client.replay();
          await refresh(res.clip ? `Replaying latest (${res.clip.id})` : "No clip to replay");
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Replay failed";
          render();
        }
        return;
      }

      if (input === "s") {
        try {
          await client.stop();
          await refresh("Stopped playback");
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Stop failed";
          render();
        }
        return;
      }

      if (input === "m") {
        try {
          if (health?.muted) {
            await client.unmute();
            await refresh("Unmuted");
          } else {
            await client.mute();
            await refresh("Muted");
          }
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Mute toggle failed";
          render();
        }
        return;
      }

      if (input === "o") {
        const current = health?.mode ?? "auto";
        const next = MODE_ORDER[(MODE_ORDER.indexOf(current) + 1) % MODE_ORDER.length]!;
        try {
          await client.setMode(next);
          await refresh(`Mode -> ${next}`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Mode switch failed";
          render();
        }
        return;
      }

      if (input === "c") {
        try {
          const res = await client.catchup();
          await refresh(`Catchup queued ${res.queued} clip(s)`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Catchup failed";
          render();
        }
        return;
      }

      if (input === "g") {
        focusRexPane(clips[selectedIndex]?.blockId);
        return;
      }

      if (input === "R") {
        await refresh("Refreshed");
      }
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      void handleKey(str);
    };

    process.stdout.write(`${ANSI.altScreenOn}${ANSI.hideCursor}`);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stdout.on("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    refreshTimer = setInterval(() => {
      void refresh();
    }, opts.refreshIntervalMs ?? 2000);
    refreshTimer.unref();

    void refresh();
  });
}

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}
