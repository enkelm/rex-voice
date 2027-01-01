import type { DaemonHealth } from "../../types.js";
import {
  isColorEnabled,
  joinLeftRight,
  padAnsi,
  rule,
  SGR,
  truncatePlain,
  visibleWidth,
} from "./ansi.js";
import type { ToastState, TuiRenderState } from "./types.js";

export interface KeyHint {
  key: string;
  label: string;
  priority: number; // 0 = always keep if possible, higher drops first on narrow viewports
}

export function formatRouteBadge(health: DaemonHealth | null, compact = false): string {
  if (!health) return `${SGR.red}${SGR.bold}● OFFLINE${SGR.reset}`;
  if (health.muted) return `${SGR.red}${SGR.bold}● MUTED${SGR.reset}`;
  if (health.mode === "off") return `${SGR.gray}○ OFF${SGR.reset}`;

  if (health.activeRoute === "rex-speaker" || health.rexSpeaker.streaming) {
    const text = compact ? "REX SPK" : `${health.mode.toUpperCase()} → REX SPEAKER`;
    return `${SGR.cyan}${SGR.bold}● ${text}${SGR.reset}`;
  }
  if (health.mode === "on") {
    return `${SGR.green}${SGR.bold}● LOCAL${SGR.reset}`;
  }
  if (health.activeRoute === "local") {
    const idle = health.desktopPresence?.idleSeconds;
    const suffix = !compact && typeof idle === "number" ? ` ${idle}s` : "";
    const text = compact ? "AUTO→LOCAL" : `AUTO → LOCAL${suffix}`;
    return `${SGR.green}● ${text}${SGR.reset}`;
  }
  if (health.activeRoute === "ntfy") {
    const reasonMap: Record<string, string> = {
      "screen-locked": "locked",
      "display-asleep": "asleep",
      "lid-closed": "lid",
      idle: "idle",
      "off-console": "away",
      "mic-in-use": "mic",
    };
    const why = reasonMap[health.desktopPresence?.reason ?? ""] ?? "away";
    const text = compact ? `NTFY:${why}` : `AUTO → NTFY (${why})`;
    return `${SGR.yellow}● ${text}${SGR.reset}`;
  }
  if (health.desktopPresence?.reason === "mic-in-use") {
    return `${SGR.yellow}● ${compact ? "MIC SILENT" : "AUTO → SILENT (mic)"}${SGR.reset}`;
  }
  return `${SGR.gray}○ ${compact ? "SILENT" : "AUTO → SILENT"}${SGR.reset}`;
}

export function renderTopHeader(state: TuiRenderState): [string, string] {
  const { cols, activeTab, health, pendingPrompts, currentPaneId } = state;
  const compact = cols < 84;
  const ultraCompact = cols < 66;

  const renderTab = (num: string, label: string, active: boolean): string => {
    const text = ultraCompact ? `${num}:${label.slice(0, 3)}` : `${num} ${label}`;
    if (active) {
      return isColorEnabled()
        ? `${SGR.bgTabActive}${SGR.bold}${SGR.brightWhite} ${text} ${SGR.reset}`
        : `[${text}]`;
    }
    return `${SGR.dim} ${text} ${SGR.reset}`;
  };

  const brand = ultraCompact
    ? `${SGR.bold}${SGR.cyan}rv${SGR.reset}`
    : `${SGR.bold}${SGR.cyan}rex-voice${SGR.reset}`;

  const tabs = `${renderTab("1", "Inbox", activeTab === "inbox")}${renderTab("2", "Settings", activeTab === "settings")}`;
  const route = formatRouteBadge(health, compact);

  const paneOverride = currentPaneId ? health?.paneModes[currentPaneId] : undefined;
  const paneTag =
    paneOverride && !compact ? ` ${SGR.magenta}[pane:${paneOverride}]${SGR.reset}` : "";
  const micTag =
    !compact &&
    health?.desktopPresence?.reason === "mic-in-use" &&
    (health.mode === "on" || health.activeRoute === "rex-speaker")
      ? ` ${SGR.yellow}[mic]${SGR.reset}`
      : "";

  const left = ` ${brand} ${tabs}  ${route}${micTag}${paneTag}`;

  const rightParts: string[] = [];
  if (pendingPrompts.length > 0 && activeTab === "settings") {
    const label = `${pendingPrompts.length} prompt${pendingPrompts.length === 1 ? "" : "s"} [A]`;
    rightParts.push(
      isColorEnabled()
        ? `${SGR.bgBannerWarn}${SGR.bold}${SGR.yellow} ${label} ${SGR.reset}`
        : `!${label}`,
    );
  }

  if (health) {
    const unheardStr =
      health.unheardCount > 0
        ? `${SGR.yellow}${SGR.bold}${health.unheardCount}${SGR.reset}${SGR.yellow}${ultraCompact ? "●" : " unheard"}${SGR.reset}`
        : `${SGR.dim}${ultraCompact ? "0●" : "0 unheard"}${SGR.reset}`;
    rightParts.push(unheardStr);

    if (cols >= 98) {
      const ttsRss =
        health.tts.warm && health.tts.rssBytes
          ? `${Math.round(health.tts.rssBytes / (1024 * 1024))}MB`
          : "cold";
      rightParts.push(`${SGR.dim}${health.tts.backend} ${ttsRss}${SGR.reset}`);
    }
  } else {
    rightParts.push(`${SGR.red}offline${SGR.reset}`);
  }

  const right = `${rightParts.join(`${SGR.dim} · ${SGR.reset}`)} `;
  return [joinLeftRight(left, right, cols, 1), rule(cols)];
}

export function renderToastBar(
  toast: ToastState | null,
  idleLeft: string,
  state: TuiRenderState,
): string {
  const { cols, health, sseConnected } = state;

  const connBadge = !health
    ? `${SGR.red}● offline${SGR.reset}`
    : sseConnected
      ? `${SGR.green}●${SGR.reset} ${SGR.dim}live${SGR.reset}`
      : `${SGR.dim}◌ poll${SGR.reset}`;

  if (toast && toast.message.trim()) {
    const iconAndColor =
      toast.severity === "success"
        ? { icon: "✓", color: SGR.green }
        : toast.severity === "error"
          ? { icon: "✗", color: SGR.red }
          : toast.severity === "warn"
            ? { icon: "▲", color: SGR.yellow }
            : { icon: "ℹ", color: SGR.cyan };

    const msgBudget = Math.max(8, cols - visibleWidth(connBadge) - 5);
    const msg = truncatePlain(toast.message, msgBudget);
    const left = ` ${iconAndColor.color}${SGR.bold}${iconAndColor.icon}${SGR.reset} ${iconAndColor.color}${msg}${SGR.reset}`;
    return joinLeftRight(left, `${connBadge} `, cols, 1);
  }

  return joinLeftRight(` ${idleLeft}`, `${connBadge} `, cols, 1);
}

export function renderKeybar(hints: readonly KeyHint[], cols: number): string {
  const safeCols = Math.max(1, cols);
  // Determine which hints fit cleanly by priority (0 always kept first, then 1, 2, ...)
  const maxPriority = hints.reduce((m, h) => Math.max(m, h.priority), 0);
  const formatHint = (h: KeyHint) =>
    `${SGR.cyan}${h.key}${SGR.reset} ${SGR.dim}${h.label}${SGR.reset}`;

  for (let cutoff = maxPriority; cutoff >= 0; cutoff -= 1) {
    const visible = hints.filter((h) => h.priority <= cutoff);
    const joined = ` ${visible.map(formatHint).join("  ")} `;
    if (visibleWidth(joined) <= safeCols) {
      return padAnsi(joined, safeCols);
    }
  }

  // Fallback for ultra-narrow terminals: greedily pack priority-0 hints
  const p0 = hints.filter((h) => h.priority === 0);
  let out = " ";
  for (let i = 0; i < p0.length; i += 1) {
    const piece = formatHint(p0[i]!);
    const sep = i === 0 ? "" : "  ";
    if (visibleWidth(out) + sep.length + visibleWidth(piece) > safeCols) break;
    out += `${sep}${piece}`;
  }
  return padAnsi(out, safeCols);
}
