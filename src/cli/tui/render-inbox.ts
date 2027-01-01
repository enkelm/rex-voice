import { basename } from "node:path";
import type { ClipRecord, PromptRecord } from "../../types.js";
import {
  highlightRow,
  isColorEnabled,
  joinLeftRight,
  padAnsi,
  rule,
  SGR,
  truncatePlain,
  visibleWidth,
  wrapText,
} from "./ansi.js";
import { type KeyHint, renderKeybar, renderToastBar, renderTopHeader } from "./chrome.js";
import { normalizeFrame } from "./screen.js";
import type { ThreadGroup, TuiRenderState } from "./types.js";

export function shortHost(host?: string): string {
  return (host ?? "").replace(/\.local$/i, "");
}

export function projectName(cwd?: string): string {
  if (!cwd?.trim()) return "";
  const cleaned = cwd.trim().replace(/[\\/]+$/, "");
  if (!cleaned || cleaned === "/") return "";
  return basename(cleaned);
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return "";
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function threadKeyFor(clip: ClipRecord): string {
  return (
    clip.sessionId ||
    clip.blockId ||
    `${shortHost(clip.host)}:${clip.agent}:${projectName(clip.cwd) || "general"}`
  );
}

export function filterClips(
  allClips: readonly ClipRecord[],
  filters: {
    host: string;
    project: string;
    agent: string;
    unheardOnly: boolean;
    searchQuery: string;
  },
): ClipRecord[] {
  const q = filters.searchQuery.trim().toLowerCase();
  return allClips.filter((c) => {
    if (filters.host && shortHost(c.host) !== filters.host) return false;
    if (filters.project && projectName(c.cwd) !== filters.project) return false;
    if (filters.agent && c.agent !== filters.agent) return false;
    if (filters.unheardOnly && c.status !== "unheard") return false;
    if (q) {
      const hay = [c.text, c.rawText, c.agent, c.host, projectName(c.cwd), c.voice, c.sink]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function buildThreads(clips: readonly ClipRecord[]): ThreadGroup[] {
  const map = new Map<string, ThreadGroup>();
  for (const c of clips) {
    const key = threadKeyFor(c);
    let grp = map.get(key);
    if (!grp) {
      grp = {
        key,
        agent: c.agent,
        host: shortHost(c.host),
        project: projectName(c.cwd) || "-",
        latest: c,
        clips: [],
        unheardCount: 0,
      };
      map.set(key, grp);
    }
    grp.clips.push(c);
    if (c.status === "unheard") grp.unheardCount += 1;
  }
  return Array.from(map.values());
}

export function getVisibleInboxData(state: TuiRenderState): {
  mode: "clips" | "threads";
  clips: ClipRecord[];
  threads: ThreadGroup[];
} {
  const clips = filterClips(state.allClips, {
    host: state.filterHost,
    project: state.filterProject,
    agent: state.filterAgent,
    unheardOnly: state.filterUnheardOnly,
    searchQuery: state.searchInputActive ? state.searchBuffer.value : state.searchQuery,
  });
  if (state.inboxView === "threads" && !state.activeThreadKey) {
    return { mode: "threads", clips, threads: buildThreads(clips) };
  }
  if (state.inboxView === "threads" && state.activeThreadKey) {
    return {
      mode: "clips",
      clips: clips.filter((c) => threadKeyFor(c) === state.activeThreadKey),
      threads: [],
    };
  }
  return { mode: "clips", clips, threads: [] };
}

export interface InboxLayoutMetrics {
  hasPromptBanner: boolean;
  listHeight: number;
  detailHeight: number;
  detailBodyLines: number;
}

export function computeInboxLayout(rows: number, hasPendingPrompts: boolean): InboxLayoutMetrics {
  const hasPromptBanner = hasPendingPrompts;
  const headerRows = 2;
  const bannerRows = hasPromptBanner ? 1 : 0;
  const filterRows = 2; // filter bar + divider
  const tableHeaderRows = 1;
  const footerRows = 3; // divider + toast/status + keybar
  const detailHeight = rows < 20 ? 4 : rows < 27 ? 5 : rows < 36 ? 6 : 7;

  const reserved = headerRows + bannerRows + filterRows + tableHeaderRows + detailHeight + footerRows;
  let listHeight = rows - reserved;
  let adjustedDetail = detailHeight;
  if (listHeight < 3) {
    const deficit = 3 - listHeight;
    adjustedDetail = Math.max(3, adjustedDetail - deficit);
    listHeight = Math.max(1, rows - (reserved - detailHeight + adjustedDetail));
  }

  return {
    hasPromptBanner,
    listHeight,
    detailHeight: adjustedDetail,
    detailBodyLines: Math.max(1, adjustedDetail - 2),
  };
}

function statusIcon(clip: ClipRecord): string {
  switch (clip.status) {
    case "playing":
      return `${SGR.green}▶${SGR.reset}`;
    case "unheard":
      return `${SGR.yellow}●${SGR.reset}`;
    case "queued":
      return `${SGR.cyan}◷${SGR.reset}`;
    case "failed":
      return `${SGR.red}✗${SGR.reset}`;
    default:
      return `${SGR.gray}✓${SGR.reset}`;
  }
}

function oldestPrompt(prompts: readonly PromptRecord[]): PromptRecord | undefined {
  if (prompts.length === 0) return undefined;
  return [...prompts].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
}

function renderPromptBanner(prompts: readonly PromptRecord[], cols: number): string {
  const oldest = oldestPrompt(prompts);
  if (!oldest) return "";
  const countPrefix = prompts.length > 1 ? `${prompts.length} prompts` : "Prompt";
  const rightAction = ` ${SGR.bold}[A] Answer${SGR.reset} `;
  const leftBudget = Math.max(10, cols - visibleWidth(rightAction) - 2);
  const questionPreview = truncatePlain(
    `${countPrefix} · ${oldest.agent}: "${oldest.question}"`,
    Math.max(6, leftBudget - 3),
  );
  const left = ` ⚑ ${questionPreview}`;
  const combined = joinLeftRight(left, rightAction, cols, 1);

  if (!isColorEnabled()) {
    return combined;
  }
  const tinted = combined.replace(/\x1b\[0m/g, `${SGR.reset}${SGR.bgBannerWarn}${SGR.yellow}`);
  return `${SGR.bgBannerWarn}${SGR.yellow}${tinted}${SGR.reset}`;
}

export function renderInbox(state: TuiRenderState): string[] {
  const { cols, rows } = state;
  const view = getVisibleInboxData(state);
  const itemCount = view.mode === "threads" ? view.threads.length : view.clips.length;
  const layout = computeInboxLayout(rows, state.pendingPrompts.length > 0);

  const selectedIndex = itemCount === 0 ? 0 : Math.max(0, Math.min(itemCount - 1, state.selectedIndex));
  let scrollOffset = Math.max(0, state.scrollOffset);
  if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
  if (selectedIndex >= scrollOffset + layout.listHeight) {
    scrollOffset = selectedIndex - layout.listHeight + 1;
  }
  if (itemCount <= layout.listHeight) scrollOffset = 0;

  const lines: string[] = [];

  // 1. Header (2 rows)
  const [headerLine, headerRule] = renderTopHeader(state);
  lines.push(headerLine, headerRule);

  // 2. Optional Pending Prompt Banner (1 row)
  if (layout.hasPromptBanner) {
    lines.push(renderPromptBanner(state.pendingPrompts, cols));
  }

  // 3. Filter bar + divider (2 rows)
  const compactFilters = cols < 86;
  const chip = (key: string, label: string, val: string, active: boolean): string => {
    if (active) {
      return `${SGR.cyan}${SGR.bold}${key}:${truncatePlain(val, 10)}${SGR.reset}`;
    }
    return compactFilters
      ? `${SGR.dim}${key}:${label}${SGR.reset}`
      : `${SGR.dim}${key}:${label} ${val}${SGR.reset}`;
  };

  const rangeText =
    itemCount === 0
      ? `${SGR.dim}0 items${SGR.reset}`
      : `${SGR.dim}${scrollOffset + 1}–${Math.min(itemCount, scrollOffset + layout.listHeight)}/${itemCount}${SGR.reset}`;

  let filterLeft: string;
  if (state.searchInputActive) {
    const inputBudget = Math.max(12, cols - visibleWidth(rangeText) - 18);
    const renderedInput = state.searchBuffer.renderSlice(inputBudget, {
      placeholder: "type to filter clips…",
      focused: true,
    });
    filterLeft = ` ${SGR.cyan}${SGR.bold}/${SGR.reset} ${renderedInput}`;
  } else if (state.activeThreadKey) {
    const firstClip = view.clips[0];
    const title = firstClip
      ? `${firstClip.agent}${projectName(firstClip.cwd) ? ` · ${projectName(firstClip.cwd)}` : ""}`
      : state.activeThreadKey;
    const searchChip = state.searchQuery
      ? `  ${SGR.green}/${truncatePlain(state.searchQuery, 14)}${SGR.reset}`
      : "";
    filterLeft = ` ${SGR.cyan}${SGR.bold}◂ Thread:${SGR.reset} ${truncatePlain(title, 28)} ${SGR.dim}(Esc back)${SGR.reset}${searchChip}`;
  } else {
    const activeSearch = state.searchQuery
      ? `${SGR.green}${SGR.bold}/${truncatePlain(state.searchQuery, 14)}${SGR.reset}`
      : `${SGR.dim}/search${SGR.reset}`;
    const chips = [
      chip("h", "host", state.filterHost || "all", Boolean(state.filterHost)),
      chip("p", "proj", state.filterProject || "all", Boolean(state.filterProject)),
      chip("a", "agent", state.filterAgent || "all", Boolean(state.filterAgent)),
      state.filterUnheardOnly
        ? `${SGR.yellow}${SGR.bold}u:unheard${SGR.reset}`
        : `${SGR.dim}u:all${SGR.reset}`,
      state.inboxView === "threads"
        ? `${SGR.cyan}${SGR.bold}t:threads${SGR.reset}`
        : `${SGR.dim}t:timeline${SGR.reset}`,
      activeSearch,
    ];
    filterLeft = ` ${chips.join(compactFilters ? " " : "  ")}`;
  }

  lines.push(joinLeftRight(filterLeft, `${rangeText} `, cols, 1));
  lines.push(rule(cols));

  // 4. Table Column Header (1 row)
  const showHost = cols >= 82;
  const showProject = cols >= 66;
  const showDur = cols >= 54;
  const hostColW = 9;
  const agentColW = 7;
  const projColW = 13;
  const durColW = 5;

  const colHeaderParts = [
    "    ", // marker (1) + space (1) + icon (1) + space (1)
    "AGE".padStart(3, " "),
    showHost ? ` ${"HOST".padEnd(hostColW, " ")}` : "",
    ` ${"AGENT".padEnd(agentColW, " ")}`,
    showProject ? ` ${"PROJECT".padEnd(projColW, " ")}` : "",
    showDur ? ` ${(view.mode === "threads" ? "CLIPS" : "DUR").padStart(durColW, " ")}` : "",
    `  ${view.mode === "threads" ? "LATEST CLIP" : "SUMMARY"}`,
  ].join("");
  lines.push(`${SGR.dim}${padAnsi(colHeaderParts, cols)}${SGR.reset}`);

  // 5. List Rows
  const hasActiveFilters = Boolean(
    state.filterHost ||
      state.filterProject ||
      state.filterAgent ||
      state.filterUnheardOnly ||
      state.searchQuery ||
      (state.searchInputActive && state.searchBuffer.value),
  );

  if (itemCount === 0) {
    const emptyMsg = hasActiveFilters
      ? "No clips match the active filters. Press x to reset filters."
      : "No voice clips archived yet. Clips from hooks or MCP will appear here.";
    const mid = Math.floor(layout.listHeight / 2);
    for (let r = 0; r < layout.listHeight; r += 1) {
      if (r === mid) {
        lines.push(padAnsi(`${SGR.dim}${truncatePlain(emptyMsg, Math.max(8, cols - 4))}${SGR.reset}`, cols, "center"));
      } else {
        lines.push("");
      }
    }
  } else if (view.mode === "threads") {
    for (let r = 0; r < layout.listHeight; r += 1) {
      const idx = scrollOffset + r;
      const th = view.threads[idx];
      if (!th) {
        lines.push("");
        continue;
      }
      const isSel = idx === selectedIndex;
      const icon = th.unheardCount > 0 ? `${SGR.yellow}●${SGR.reset}` : `${SGR.gray}✓${SGR.reset}`;
      const age = formatRelativeTime(th.latest.createdAt).padStart(3, " ");
      const hostStr = showHost ? ` ${truncatePlain(th.host || "-", hostColW).padEnd(hostColW, " ")}` : "";
      const agentStr = ` ${truncatePlain(th.agent, agentColW).padEnd(agentColW, " ")}`;
      const projStr = showProject ? ` ${truncatePlain(th.project || "-", projColW).padEnd(projColW, " ")}` : "";
      const countStr = showDur ? ` ${`[${th.clips.length}]`.padStart(durColW, " ")}` : "";
      const prefixW =
        1 + // highlight marker
        2 + // " icon"
        1 +
        age.length +
        hostStr.length +
        agentStr.length +
        projStr.length +
        countStr.length +
        2;
      const preview = truncatePlain(th.latest.text, Math.max(6, cols - prefixW - 1));
      const rowBody =
        ` ${icon} ${SGR.dim}${age}${SGR.reset}` +
        `${SGR.gray}${hostStr}${SGR.reset}` +
        `${SGR.cyan}${agentStr}${SGR.reset}` +
        `${SGR.blue}${projStr}${SGR.reset}` +
        `${SGR.yellow}${countStr}${SGR.reset}  ${preview}`;
      lines.push(highlightRow(rowBody, cols, { selected: isSel }));
    }
  } else {
    for (let r = 0; r < layout.listHeight; r += 1) {
      const idx = scrollOffset + r;
      const clip = view.clips[idx];
      if (!clip) {
        lines.push("");
        continue;
      }
      const isSel = idx === selectedIndex;
      const age = formatRelativeTime(clip.createdAt).padStart(3, " ");
      const hostStr = showHost
        ? ` ${truncatePlain(shortHost(clip.host) || "-", hostColW).padEnd(hostColW, " ")}`
        : "";
      const agentStr = ` ${truncatePlain(clip.agent, agentColW).padEnd(agentColW, " ")}`;
      const projStr = showProject
        ? ` ${truncatePlain(projectName(clip.cwd) || "-", projColW).padEnd(projColW, " ")}`
        : "";
      const durStr = showDur
        ? ` ${(clip.durationMs ? `${(clip.durationMs / 1000).toFixed(1)}s` : "").padStart(durColW, " ")}`
        : "";
      const prefixW =
        1 +
        2 +
        1 +
        age.length +
        hostStr.length +
        agentStr.length +
        projStr.length +
        durStr.length +
        2;
      const preview = truncatePlain(clip.text, Math.max(6, cols - prefixW - 1));
      const rowBody =
        ` ${statusIcon(clip)} ${SGR.dim}${age}${SGR.reset}` +
        `${SGR.gray}${hostStr}${SGR.reset}` +
        `${SGR.cyan}${agentStr}${SGR.reset}` +
        `${SGR.blue}${projStr}${SGR.reset}` +
        `${SGR.dim}${durStr}${SGR.reset}  ${preview}`;
      lines.push(highlightRow(rowBody, cols, { selected: isSel }));
    }
  }

  // 6. Adaptive Detail Pane
  lines.push(rule(cols));
  const selectedClip =
    view.mode === "threads" ? view.threads[selectedIndex]?.latest : view.clips[selectedIndex];

  if (selectedClip) {
    const hasRaw = Boolean(
      selectedClip.rawText && selectedClip.rawText.trim() !== selectedClip.text.trim(),
    );
    const modeBadge =
      state.showRawText && hasRaw
        ? `${SGR.magenta}${SGR.bold}ORIGINAL${SGR.reset}`
        : `${SGR.cyan}${SGR.bold}VOICE MEMO${SGR.reset}`;
    const metaParts = [
      shortHost(selectedClip.host) || null,
      projectName(selectedClip.cwd) || null,
      selectedClip.agent,
      selectedClip.voice ? `voice:${selectedClip.voice}` : null,
      selectedClip.sink ? `sink:${selectedClip.sink}` : null,
    ].filter(Boolean);
    const metaLeft = ` ${modeBadge}  ${SGR.dim}${metaParts.join(" · ")}${SGR.reset}`;
    const metaRight = hasRaw
      ? `${SGR.dim}[v] ${state.showRawText ? "memo" : "raw"}${SGR.reset} `
      : "";
    lines.push(joinLeftRight(metaLeft, metaRight, cols, 1));

    const content = state.showRawText && hasRaw ? selectedClip.rawText! : selectedClip.text;
    const wrapped = wrapText(content, Math.max(10, cols - 2), layout.detailBodyLines);
    for (let i = 0; i < layout.detailBodyLines; i += 1) {
      lines.push(` ${wrapped[i] ?? ""}`);
    }
  } else {
    lines.push(` ${SGR.dim}Select a clip to inspect full memo text and metadata.${SGR.reset}`);
    for (let i = 0; i < layout.detailBodyLines; i += 1) {
      lines.push("");
    }
  }

  // 7. Footer: divider + dedicated toast/status bar + concise keybar
  lines.push(rule(cols));

  const idleStatus = state.searchInputActive
    ? `${SGR.cyan}Filtering clips${SGR.reset} ${SGR.dim}· Enter keep · Esc clear${SGR.reset}`
    : hasActiveFilters
      ? `${SGR.dim}Filtered: ${itemCount}/${state.allClips.length} clips · press x to clear${SGR.reset}`
      : `${SGR.dim}${state.allClips.length} clip${state.allClips.length === 1 ? "" : "s"} in archive${SGR.reset}`;

  lines.push(renderToastBar(state.toast, idleStatus, state));

  const hints: KeyHint[] = state.searchInputActive
    ? [
        { key: "Enter", label: "apply", priority: 0 },
        { key: "Esc", label: "clear", priority: 0 },
        { key: "Ctrl+U", label: "erase", priority: 1 },
      ]
    : [
        { key: "Enter", label: view.mode === "threads" ? "open" : "play", priority: 0 },
        ...(state.pendingPrompts.length > 0
          ? [{ key: "A", label: "answer", priority: 0 } satisfies KeyHint]
          : []),
        { key: "/", label: "search", priority: 1 },
        { key: "b", label: "brief", priority: 2 },
        { key: "o", label: "mode", priority: 1 },
        { key: "m", label: state.health?.muted ? "unmute" : "mute", priority: 2 },
        { key: "Tab", label: "settings", priority: 1 },
        { key: "?", label: "keys", priority: 0 },
        { key: "q", label: "quit", priority: 0 },
      ];

  lines.push(renderKeybar(hints, cols));

  return normalizeFrame(lines, cols, rows);
}
