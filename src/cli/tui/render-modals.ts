import {
  highlightRow,
  isColorEnabled,
  joinLeftRight,
  rule,
  SGR,
  truncatePlain,
  visibleWidth,
  wrapText,
} from "./ansi.js";
import { buildModalBox, compositeModal } from "./screen.js";
import type {
  HelpModalState,
  ModalState,
  PickerModalState,
  PickerOption,
  PromptModalState,
  TextModalState,
} from "./types.js";

export function filterPickerOptions(
  options: readonly PickerOption[],
  query: string,
): PickerOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter((opt) => {
    const hay = `${opt.label} ${opt.value} ${opt.detail ?? ""} ${opt.badge ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}

export function computePickerVisibleRows(rows: number, totalOptions?: number): number {
  // Modal borders/footer (4) + filter input + rule (2) + outer margin (4)
  const cap = Math.max(3, Math.min(10, rows - 10));
  if (totalOptions === undefined) return cap;
  return Math.max(3, Math.min(cap, Math.max(3, totalOptions)));
}

export function renderPickerModal(
  modal: PickerModalState,
  cols: number,
  rows: number,
): string[] {
  const boxWidth = Math.max(34, Math.min(64, cols - 4));
  const contentW = Math.max(12, boxWidth - 4);
  const filtered = filterPickerOptions(modal.options, modal.filter.value);
  const listRows = computePickerVisibleRows(rows, modal.options.length);

  const selectedIndex =
    filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, modal.selectedIndex));
  let scrollOffset = Math.max(0, modal.scrollOffset);
  if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
  if (selectedIndex >= scrollOffset + listRows) {
    scrollOffset = selectedIndex - listRows + 1;
  }
  if (filtered.length <= listRows) scrollOffset = 0;

  const body: string[] = [];

  // Filter input line
  const filterLabel = `${SGR.cyan}Filter:${SGR.reset} `;
  const filterBudget = Math.max(8, contentW - visibleWidth(filterLabel));
  const renderedFilter = modal.filter.renderSlice(filterBudget, {
    placeholder: "type to filter options…",
    focused: true,
  });
  body.push(`${filterLabel}${renderedFilter}`);
  body.push(rule(contentW));

  if (filtered.length === 0) {
    body.push(` ${SGR.dim}No matching options. Press Backspace or Ctrl+U to clear filter.${SGR.reset}`);
    for (let i = 1; i < listRows; i += 1) body.push("");
  } else {
    for (let r = 0; r < listRows; r += 1) {
      const idx = scrollOffset + r;
      const opt = filtered[idx];
      if (!opt) {
        body.push("");
        continue;
      }
      const isSelected = idx === selectedIndex;
      const isActive = opt.value === modal.currentValue;
      const check = isActive ? `${SGR.green}${SGR.bold}✓${SGR.reset}` : " ";
      const badge = opt.badge ? ` ${SGR.cyan}[${opt.badge}]${SGR.reset}` : "";
      const rightText = opt.detail
        ? `${SGR.dim}${truncatePlain(opt.detail, Math.max(8, Math.floor(contentW * 0.42)))}${SGR.reset}${badge}`
        : badge;
      const labelColor = isSelected
        ? `${SGR.bold}${SGR.brightWhite}`
        : isActive
          ? SGR.green
          : SGR.white;
      const leftText = ` ${check} ${labelColor}${opt.label}${SGR.reset}`;
      const rowInner = joinLeftRight(leftText, rightText, Math.max(8, contentW - 1), 1);
      body.push(highlightRow(rowInner, contentW, { selected: isSelected }));
    }
  }

  const countSub =
    filtered.length > 0
      ? `${selectedIndex + 1}/${filtered.length}`
      : `0/${modal.options.length}`;
  const previewHint =
    modal.previewKind === "voice"
      ? " · Ctrl+P preview"
      : modal.previewKind === "cue"
        ? " · Ctrl+P play"
        : "";
  const footerHint = `↑/↓ move · Enter select${previewHint} · Esc cancel`;

  return buildModalBox(modal.title, body, footerHint, boxWidth, {
    subtitle: modal.subtitle ? `${modal.subtitle} · ${countSub}` : countSub,
    maxHeight: Math.max(9, rows - 2),
  });
}

export function renderTextModal(
  modal: TextModalState,
  cols: number,
  rows: number,
): string[] {
  const boxWidth = Math.max(36, Math.min(68, cols - 4));
  const contentW = Math.max(12, boxWidth - 4);
  const body: string[] = [];

  const descLines = wrapText(modal.description, contentW, rows < 20 ? 2 : 3);
  for (const line of descLines) {
    body.push(`${SGR.dim}${line}${SGR.reset}`);
  }
  body.push("");

  // Framed input field
  const inputBg = isColorEnabled() ? SGR.bgSelect : "";
  const renderedInput = modal.buffer.renderSlice(Math.max(8, contentW - 2), {
    placeholder: modal.placeholder ?? "",
    focused: true,
  });
  const paddedField = ` ${renderedInput} `;
  if (inputBg) {
    const tinted = paddedField.replace(/\x1b\[0m/g, `${SGR.reset}${inputBg}`);
    body.push(`${inputBg}${tinted}${SGR.reset}`);
  } else {
    body.push(`[${modal.buffer.renderSlice(Math.max(6, contentW - 2), { placeholder: modal.placeholder, focused: true })}]`);
  }

  if (modal.error) {
    body.push(`${SGR.red}${SGR.bold}✗ ${truncatePlain(modal.error, Math.max(8, contentW - 2))}${SGR.reset}`);
  } else {
    body.push(`${SGR.dim}Paste supported · ←/→ cursor · Ctrl+U clear · Ctrl+W del word${SGR.reset}`);
  }

  return buildModalBox(
    `Edit ${modal.title}`,
    body,
    "Enter save · Esc cancel",
    boxWidth,
    { maxHeight: Math.max(9, rows - 2) },
  );
}

export function renderPromptModal(
  modal: PromptModalState,
  cols: number,
  rows: number,
): string[] {
  const boxWidth = Math.max(38, Math.min(72, cols - 4));
  const contentW = Math.max(12, boxWidth - 4);
  const p = modal.prompt;
  const choices = p.choices ?? [];

  const body: string[] = [];

  // Wrapped full question
  const maxQ = rows < 20 ? 3 : 5;
  const questionLines = wrapText(p.question, contentW, maxQ);
  for (const line of questionLines) {
    body.push(`${SGR.brightWhite}${SGR.bold}${line}${SGR.reset}`);
  }

  if (choices.length > 0) {
    body.push("");
    body.push(`${SGR.dim}Quick choices (press number when reply is empty):${SGR.reset}`);
    const choiceMaxLines = Math.min(choices.length, rows < 20 ? 3 : 6);
    for (let i = 0; i < choiceMaxLines; i += 1) {
      const c = choices[i]!;
      body.push(`  ${SGR.cyan}${SGR.bold}[${i + 1}]${SGR.reset} ${truncatePlain(c, Math.max(8, contentW - 6))}`);
    }
    if (choices.length > choiceMaxLines) {
      body.push(`  ${SGR.dim}… +${choices.length - choiceMaxLines} more choices${SGR.reset}`);
    }
  }

  body.push("");
  if (modal.submitting) {
    body.push(`${SGR.yellow}Sending reply to ${p.agent}…${SGR.reset}`);
  } else {
    const label = `${SGR.cyan}${SGR.bold}Reply:${SGR.reset} `;
    const inputBudget = Math.max(8, contentW - visibleWidth(label));
    const rendered = modal.buffer.renderSlice(inputBudget, {
      placeholder: choices.length > 0 ? "type custom reply or press 1–" + choices.length : "type your reply…",
      focused: true,
    });
    body.push(`${label}${rendered}`);
  }

  if (modal.error) {
    body.push(`${SGR.red}✗ ${truncatePlain(modal.error, Math.max(8, contentW - 2))}${SGR.reset}`);
  }

  const footerHint =
    choices.length > 0
      ? `1–${choices.length} quick choice · Enter send · Esc cancel`
      : "Enter send · ←/→ cursor · Esc cancel";

  return buildModalBox(`Pending Prompt · ${p.agent}`, body, footerHint, boxWidth, {
    borderColor: SGR.yellow,
    titleColor: `${SGR.bold}${SGR.yellow}`,
    maxHeight: Math.max(10, rows - 2),
  });
}

interface HelpEntry {
  key: string;
  desc: string;
}

interface HelpGroup {
  title: string;
  entries: readonly HelpEntry[];
}

const HELP_GROUPS: readonly HelpGroup[] = [
  {
    title: "Navigation",
    entries: [
      { key: "j/k  ↑/↓", desc: "Move selection" },
      { key: "PgUp/PgDn", desc: "Scroll page" },
      { key: "Home/End", desc: "Jump top / bottom" },
      { key: "1/2  Tab", desc: "Inbox / Settings" },
      { key: "Esc", desc: "Dismiss overlay/view" },
      { key: "? / q", desc: "Help / Quit" },
    ],
  },
  {
    title: "Playback & Routing",
    entries: [
      { key: "Enter/Spc", desc: "Replay / open thread" },
      { key: "b / c", desc: "Briefing / Catchup" },
      { key: "r / s", desc: "Replay last / Stop" },
      { key: "m / o", desc: "Mute / Cycle mode" },
      { key: "P / g", desc: "Pane mode / Focus" },
      { key: "A", desc: "Answer prompt" },
    ],
  },
  {
    title: "Filters & View",
    entries: [
      { key: "/", desc: "Live search clips" },
      { key: "h / p / a", desc: "Host / proj / agent" },
      { key: "u / t", desc: "Unheard / Threads" },
      { key: "v / x", desc: "Raw text / Reset" },
      { key: "R", desc: "Refresh all data" },
    ],
  },
  {
    title: "Settings",
    entries: [
      { key: "[/]  H/L", desc: "Switch section" },
      { key: "←/→  h/l", desc: "Adjust setting" },
      { key: "Enter/Spc", desc: "Toggle / pick / edit" },
      { key: "T", desc: "Preview voice / cue" },
      { key: "R", desc: "Rescan dev & models" },
    ],
  },
];

function buildHelpBodyLines(contentW: number): string[] {
  const twoCol = contentW >= 66;
  const formatEntry = (e: HelpEntry, width: number): string => {
    const keyW = Math.min(11, Math.max(9, Math.floor(width * 0.34)));
    const keyStr = truncatePlain(e.key, keyW).padEnd(keyW, " ");
    const descStr = truncatePlain(e.desc, Math.max(6, width - keyW - 1));
    return `${SGR.cyan}${keyStr}${SGR.reset} ${SGR.white}${descStr}${SGR.reset}`;
  };

  if (!twoCol) {
    const lines: string[] = [];
    for (let g = 0; g < HELP_GROUPS.length; g += 1) {
      const grp = HELP_GROUPS[g]!;
      if (g > 0) lines.push("");
      lines.push(`${SGR.bold}${SGR.brightWhite}${grp.title}${SGR.reset}`);
      for (const entry of grp.entries) {
        lines.push(` ${formatEntry(entry, Math.max(14, contentW - 1))}`);
      }
    }
    return lines;
  }

  const colW = Math.floor((contentW - 3) / 2);
  const renderCol = (groups: readonly HelpGroup[]): string[] => {
    const out: string[] = [];
    for (let g = 0; g < groups.length; g += 1) {
      const grp = groups[g]!;
      if (g > 0) out.push("");
      out.push(`${SGR.bold}${SGR.brightWhite}${grp.title}${SGR.reset}`);
      for (const entry of grp.entries) {
        out.push(formatEntry(entry, colW));
      }
    }
    return out;
  };

  const leftCol = renderCol([HELP_GROUPS[0]!, HELP_GROUPS[2]!]);
  const rightCol = renderCol([HELP_GROUPS[1]!, HELP_GROUPS[3]!]);
  const maxLen = Math.max(leftCol.length, rightCol.length);
  const combined: string[] = [];
  for (let i = 0; i < maxLen; i += 1) {
    const l = leftCol[i] ?? "";
    const r = rightCol[i] ?? "";
    const lW = visibleWidth(l);
    const pad = " ".repeat(Math.max(0, colW - lW));
    combined.push(`${l}${pad} ${SGR.dim}│${SGR.reset} ${r}`);
  }
  return combined;
}

export function renderHelpModal(
  modal: HelpModalState,
  cols: number,
  rows: number,
): string[] {
  const boxWidth = Math.max(40, Math.min(78, cols - 4));
  const contentW = Math.max(16, boxWidth - 4);
  const allLines = buildHelpBodyLines(contentW);
  const maxBody = Math.max(4, rows - 6);
  const maxScroll = Math.max(0, allLines.length - maxBody);
  const offset = Math.max(0, Math.min(maxScroll, modal.scrollOffset));
  const visible = allLines.slice(offset, offset + maxBody);

  const sub =
    maxScroll > 0 ? `${offset + 1}–${offset + visible.length}/${allLines.length}` : undefined;
  const footerHint =
    maxScroll > 0
      ? "↑/↓ scroll · Esc / ? close"
      : "Esc / ? / Enter close";

  return buildModalBox("Keyboard Shortcuts", visible, footerHint, boxWidth, {
    subtitle: sub,
    maxHeight: Math.max(8, rows - 2),
  });
}

export function renderModalOverlay(
  baseLines: readonly string[],
  modal: ModalState,
  cols: number,
  rows: number,
): string[] {
  if (!modal) return [...baseLines];

  let modalBox: string[];
  switch (modal.kind) {
    case "picker":
      modalBox = renderPickerModal(modal, cols, rows);
      break;
    case "text":
      modalBox = renderTextModal(modal, cols, rows);
      break;
    case "prompt":
      modalBox = renderPromptModal(modal, cols, rows);
      break;
    case "help":
      modalBox = renderHelpModal(modal, cols, rows);
      break;
  }

  return compositeModal(baseLines, modalBox, cols, rows);
}
