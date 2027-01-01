import {
  BOX,
  highlightRow,
  isColorEnabled,
  joinLeftRight,
  padAnsi,
  rule,
  SGR,
  truncateAnsi,
  truncatePlain,
  visibleWidth,
  wrapText,
} from "./ansi.js";
import { type KeyHint, renderKeybar, renderToastBar, renderTopHeader } from "./chrome.js";
import { normalizeFrame } from "./screen.js";
import {
  findClosestStopIndex,
  getCategoryStatus,
  getSettingActionHint,
  getSettingsForCategory,
  SETTINGS_CATEGORIES,
  type SettingItemDef,
} from "./settings-schema.js";
import type { SettingsContext, TuiRenderState } from "./types.js";

export const WIDE_SETTINGS_MIN_COLS = 88;
const RAIL_WIDTH = 23;

export function makeSettingsContext(state: TuiRenderState): SettingsContext {
  return {
    config: state.config,
    health: state.health,
    devices: state.devices,
    models: state.models,
    pocketVoices: state.pocketVoices,
  };
}

export interface SettingsLayoutMetrics {
  wide: boolean;
  bodyHeight: number;
  paneWidth: number;
  listHeight: number;
  inspectorHeight: number;
}

export function computeSettingsLayout(cols: number, rows: number): SettingsLayoutMetrics {
  const wide = cols >= WIDE_SETTINGS_MIN_COLS;
  const headerRows = 2;
  const footerRows = 3; // divider + toast + keybar
  const bodyHeight = Math.max(6, rows - headerRows - footerRows);

  const paneWidth = wide ? Math.max(30, cols - RAIL_WIDTH - 1) : cols;
  const subHeaderRows = 2; // category header/tabs + divider
  const inspectorHeight = bodyHeight >= 15 ? 5 : bodyHeight >= 11 ? 4 : 3;
  const listHeight = Math.max(2, bodyHeight - subHeaderRows - inspectorHeight);

  return {
    wide,
    bodyHeight,
    paneWidth,
    listHeight,
    inspectorHeight,
  };
}

function renderToggleControl(val: boolean, dimmed: boolean): string {
  if (dimmed) {
    return val ? `${SGR.dim}● ON${SGR.reset}` : `${SGR.dim}○ OFF${SGR.reset}`;
  }
  if (val) {
    return isColorEnabled()
      ? `${SGR.green}${SGR.bold}● ON${SGR.reset}`
      : "[● ON]";
  }
  return `${SGR.dim}○ OFF${SGR.reset}`;
}

function renderSegmentedControl(
  item: SettingItemDef,
  ctx: SettingsContext,
  dimmed: boolean,
  maxWidth: number,
): string {
  const segments = item.segments ?? [];
  const current = item.getSegmentValue?.(ctx) ?? "";
  if (segments.length === 0) return "";

  const renderedParts = segments.map((seg) => {
    const active = seg.value === current;
    if (dimmed) {
      return active ? `${SGR.dim}[${seg.label}]${SGR.reset}` : `${SGR.dim}${seg.label}${SGR.reset}`;
    }
    if (active) {
      return isColorEnabled()
        ? `${SGR.bgPillActive}${SGR.brightCyan}${SGR.bold} ${seg.label} ${SGR.reset}`
        : `[${seg.label}]`;
    }
    return `${SGR.dim}${seg.label}${SGR.reset}`;
  });

  const full = renderedParts.join(`${SGR.dim} · ${SGR.reset}`);
  if (visibleWidth(full) <= maxWidth) {
    return full;
  }

  // Tighter spacing without middle dots
  const tight = renderedParts.join(" ");
  if (visibleWidth(tight) <= maxWidth) {
    return tight;
  }

  // Compact fallback for narrow panes
  const activeSeg = segments.find((s) => s.value === current)?.label ?? current;
  const label = truncatePlain(activeSeg, Math.max(4, maxWidth - 4));
  if (dimmed) {
    return `${SGR.dim}◀ ${label} ▶${SGR.reset}`;
  }
  return `${SGR.dim}◀${SGR.reset} ${SGR.brightCyan}${SGR.bold}${label}${SGR.reset} ${SGR.dim}▶${SGR.reset}`;
}

function renderSliderControl(
  item: SettingItemDef,
  ctx: SettingsContext,
  dimmed: boolean,
  maxWidth: number,
): string {
  const stops = item.stops ?? [];
  if (stops.length === 0) return "";
  const cur = item.getSliderValue?.(ctx) ?? stops[0]!.value;
  const idx = findClosestStopIndex(stops, cur);
  const label = stops[idx]?.label ?? String(cur);

  // Build crisp step bar: e.g. ━━━●── 25%
  const slots = stops.length;
  const filled = "━".repeat(idx);
  const unfilled = "─".repeat(Math.max(0, slots - 1 - idx));

  const bar = dimmed
    ? `${SGR.dim}${filled}●${unfilled}${SGR.reset}`
    : `${SGR.cyan}${filled}${SGR.reset}${SGR.brightCyan}${SGR.bold}●${SGR.reset}${SGR.dim}${unfilled}${SGR.reset}`;

  const valueText = dimmed
    ? `${SGR.dim}${label}${SGR.reset}`
    : `${SGR.brightWhite}${label}${SGR.reset}`;

  const full = `${bar}  ${valueText}`;
  if (visibleWidth(full) <= maxWidth) {
    return full;
  }
  return truncateAnsi(`${SGR.dim}◀${SGR.reset} ${valueText} ${SGR.dim}▶${SGR.reset}`, maxWidth);
}

function renderPickerControl(
  item: SettingItemDef,
  ctx: SettingsContext,
  dimmed: boolean,
  maxWidth: number,
): string {
  const raw = item.formatPickerValue?.(ctx) ?? item.getPickerValue?.(ctx) ?? "";
  const valueBudget = Math.max(4, maxWidth - 2);
  const display = truncatePlain(raw || "(none)", valueBudget);
  if (dimmed) {
    return `${SGR.dim}${display} ▾${SGR.reset}`;
  }
  const color = raw ? SGR.brightWhite : SGR.dim;
  return `${color}${display}${SGR.reset} ${SGR.cyan}▾${SGR.reset}`;
}

function renderTextControl(
  item: SettingItemDef,
  ctx: SettingsContext,
  dimmed: boolean,
  maxWidth: number,
): string {
  const raw = item.getTextValue?.(ctx)?.trim() ?? "";
  const suffix = maxWidth >= 18 ? " ✎" : "";
  const valueBudget = Math.max(4, maxWidth - visibleWidth(suffix));
  const shown = raw ? truncatePlain(raw, valueBudget) : truncatePlain(item.emptyDisplay ?? "(not set)", valueBudget);
  if (dimmed || !raw) {
    return `${SGR.dim}${shown}${suffix}${SGR.reset}`;
  }
  return `${SGR.brightWhite}${shown}${SGR.reset}${SGR.dim}${suffix}${SGR.reset}`;
}

function renderSettingRow(
  item: SettingItemDef,
  ctx: SettingsContext,
  selected: boolean,
  width: number,
): string {
  const dimmed = item.isDimmed?.(ctx) ?? false;
  const innerWidth = Math.max(10, width - 1); // 1 col reserved by highlightRow for accent bar
  const labelW = Math.min(25, Math.max(16, Math.floor(innerWidth * 0.4)));
  const controlBudget = Math.max(8, innerWidth - labelW - 3);

  const labelText = truncatePlain(item.label, labelW).padEnd(labelW, " ");
  const styledLabel = dimmed
    ? `${SGR.dim}${labelText}${SGR.reset}`
    : selected
      ? `${SGR.bold}${SGR.brightWhite}${labelText}${SGR.reset}`
      : `${SGR.white}${labelText}${SGR.reset}`;

  let controlStr: string;
  switch (item.controlType) {
    case "toggle":
      controlStr = renderToggleControl(item.getBool?.(ctx) ?? false, dimmed);
      break;
    case "segmented":
      controlStr = renderSegmentedControl(item, ctx, dimmed, controlBudget);
      break;
    case "slider":
      controlStr = renderSliderControl(item, ctx, dimmed, controlBudget);
      break;
    case "picker":
      controlStr = renderPickerControl(item, ctx, dimmed, controlBudget);
      break;
    case "text":
      controlStr = renderTextControl(item, ctx, dimmed, controlBudget);
      break;
  }

  const content = ` ${styledLabel}  ${truncateAnsi(controlStr, controlBudget)}`;
  return highlightRow(content, width, {
    selected,
    accent: dimmed ? SGR.gray : SGR.cyan,
  });
}

function renderInspector(
  item: SettingItemDef | undefined,
  ctx: SettingsContext,
  width: number,
  height: number,
): string[] {
  const lines: string[] = [rule(width)];
  const bodyRows = Math.max(1, height - 1);

  if (!item) {
    lines.push(` ${SGR.dim}Select a setting to view details.${SGR.reset}`);
    while (lines.length < height) lines.push("");
    return lines;
  }

  const dimmed = item.isDimmed?.(ctx) ?? false;
  const actionHint = getSettingActionHint(item, ctx);
  const titleBadge = dimmed ? ` ${SGR.dim}(inactive)${SGR.reset}` : "";
  const titleLeft = ` ${SGR.bold}${dimmed ? SGR.dim : SGR.brightWhite}${item.label}${SGR.reset}${titleBadge}`;
  const titleRight = `${SGR.cyan}${actionHint}${SGR.reset} `;
  lines.push(joinLeftRight(titleLeft, titleRight, width, 1));

  const remaining = bodyRows - 1;
  if (remaining <= 0) return lines;

  const inactiveReason = item.inactiveReason?.(ctx) ?? null;
  const contextNote = item.contextNote?.(ctx) ?? null;
  const noteLine = inactiveReason
    ? ` ${SGR.yellow}▲ ${truncatePlain(inactiveReason, Math.max(8, width - 4))}${SGR.reset}`
    : contextNote
      ? ` ${SGR.dim}ℹ ${truncatePlain(contextNote, Math.max(8, width - 4))}${SGR.reset}`
      : null;

  const descRows = noteLine && remaining >= 2 ? remaining - 1 : remaining;
  const wrappedDesc = wrapText(item.description, Math.max(10, width - 2), descRows);
  for (let i = 0; i < descRows; i += 1) {
    lines.push(` ${SGR.dim}${wrappedDesc[i] ?? ""}${SGR.reset}`);
  }
  if (noteLine && lines.length < height) {
    lines.push(noteLine);
  }
  while (lines.length < height) {
    lines.push("");
  }

  return lines.slice(0, height);
}

function renderCategoryRail(
  state: TuiRenderState,
  ctx: SettingsContext,
  height: number,
): string[] {
  const lines: string[] = [];
  lines.push(padAnsi(` ${SGR.dim}${SGR.bold}SECTIONS${SGR.reset}`, RAIL_WIDTH));
  lines.push(rule(RAIL_WIDTH));

  for (const cat of SETTINGS_CATEGORIES) {
    const selected = cat.id === state.settingsCategory;
    const status = getCategoryStatus(cat.id, ctx);
    const dot = status.active
      ? `${SGR.green}●${SGR.reset}`
      : `${SGR.dim}○${SGR.reset}`;
    const label = selected
      ? `${SGR.bold}${SGR.brightWhite}${cat.label}${SGR.reset}`
      : `${SGR.white}${cat.label}${SGR.reset}`;
    const right = `${SGR.dim}${status.count}${SGR.reset} ${dot} `;
    const left = ` ${label}`;
    const inner = joinLeftRight(left, right, RAIL_WIDTH - 1, 1);
    lines.push(highlightRow(inner, RAIL_WIDTH, { selected }));
  }

  // Subtle helper block near bottom of rail when space allows
  while (lines.length < height - 2) {
    lines.push(" ".repeat(RAIL_WIDTH));
  }
  if (lines.length < height - 1) {
    lines.push(padAnsi(` ${SGR.dim}[ / ] switch section${SGR.reset}`, RAIL_WIDTH));
  }
  if (lines.length < height) {
    const devText = `${ctx.devices.length} dev · ${ctx.models.length} llm`;
    lines.push(padAnsi(` ${SGR.dim}${truncatePlain(devText, RAIL_WIDTH - 2)}${SGR.reset}`, RAIL_WIDTH));
  }

  return lines.slice(0, height).map((line) => padAnsi(line, RAIL_WIDTH));
}

function renderCompactCategoryBar(
  state: TuiRenderState,
  ctx: SettingsContext,
  cols: number,
): string {
  const tabs = SETTINGS_CATEGORIES.map((cat) => {
    const active = cat.id === state.settingsCategory;
    const status = getCategoryStatus(cat.id, ctx);
    const dot = status.active ? `${SGR.green}·${SGR.reset}` : "";
    if (active) {
      return isColorEnabled()
        ? `${SGR.bgPillActive}${SGR.bold}${SGR.brightCyan} ${cat.shortLabel} ${SGR.reset}`
        : `[${cat.shortLabel}]`;
    }
    return `${SGR.dim}${cat.shortLabel}${dot}${SGR.reset}`;
  });
  const left = ` ${tabs.join("  ")}`;
  const right = cols >= 68 ? `${SGR.dim}[/]${SGR.reset} ` : "";
  return joinLeftRight(left, right, cols, 1);
}

export function renderSettings(state: TuiRenderState): string[] {
  const { cols, rows } = state;
  const ctx = makeSettingsContext(state);
  const layout = computeSettingsLayout(cols, rows);
  const items = getSettingsForCategory(state.settingsCategory, ctx);
  const catDef =
    SETTINGS_CATEGORIES.find((c) => c.id === state.settingsCategory) ?? SETTINGS_CATEGORIES[0]!;

  const rawIdx = state.settingsIndexByCategory[state.settingsCategory] ?? 0;
  const selectedIndex = items.length === 0 ? 0 : Math.max(0, Math.min(items.length - 1, rawIdx));
  let scrollOffset = Math.max(0, state.settingsScrollByCategory[state.settingsCategory] ?? 0);
  if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
  if (selectedIndex >= scrollOffset + layout.listHeight) {
    scrollOffset = selectedIndex - layout.listHeight + 1;
  }
  if (items.length <= layout.listHeight) scrollOffset = 0;

  const focusedItem = items[selectedIndex];
  const lines: string[] = [];

  // 1. Top Header (2 rows)
  const [headerLine, headerRule] = renderTopHeader(state);
  lines.push(headerLine, headerRule);

  // Build right/main settings pane lines (bodyHeight rows)
  const paneLines: string[] = [];

  if (layout.wide) {
    const rangeStr =
      items.length > layout.listHeight
        ? `${SGR.dim}${scrollOffset + 1}–${Math.min(items.length, scrollOffset + layout.listHeight)}/${items.length}${SGR.reset} `
        : `${SGR.dim}${items.length} item${items.length === 1 ? "" : "s"}${SGR.reset} `;
    const paneTitle = ` ${SGR.bold}${SGR.cyan}${catDef.label}${SGR.reset}  ${SGR.dim}${truncatePlain(catDef.description, Math.max(8, layout.paneWidth - catDef.label.length - 14))}${SGR.reset}`;
    paneLines.push(joinLeftRight(paneTitle, rangeStr, layout.paneWidth, 1));
    paneLines.push(rule(layout.paneWidth));
  } else {
    paneLines.push(renderCompactCategoryBar(state, ctx, layout.paneWidth));
    paneLines.push(rule(layout.paneWidth));
  }

  // Settings rows
  for (let r = 0; r < layout.listHeight; r += 1) {
    const idx = scrollOffset + r;
    const item = items[idx];
    if (!item) {
      paneLines.push("");
      continue;
    }
    paneLines.push(renderSettingRow(item, ctx, idx === selectedIndex, layout.paneWidth));
  }

  // Inspector panel anchored at bottom of settings pane
  const inspectorLines = renderInspector(focusedItem, ctx, layout.paneWidth, layout.inspectorHeight);
  paneLines.push(...inspectorLines);

  if (layout.wide) {
    const railLines = renderCategoryRail(state, ctx, layout.bodyHeight);
    const inspectorTopRow = layout.bodyHeight - layout.inspectorHeight;
    for (let y = 0; y < layout.bodyHeight; y += 1) {
      const leftPart = padAnsi(railLines[y] ?? "", RAIL_WIDTH);
      const rightPart = padAnsi(paneLines[y] ?? "", layout.paneWidth);
      const divider =
        y === 1
          ? `${SGR.dim}${BOX.x}${SGR.reset}`
          : y === inspectorTopRow
            ? `${SGR.dim}${BOX.l}${SGR.reset}`
            : `${SGR.dim}${BOX.v}${SGR.reset}`;
      lines.push(`${leftPart}${divider}${rightPart}`);
    }
  } else {
    for (let y = 0; y < layout.bodyHeight; y += 1) {
      lines.push(padAnsi(paneLines[y] ?? "", cols));
    }
  }

  // Footer: divider + dedicated toast/status bar + concise keybar
  lines.push(rule(cols));

  const preview = focusedItem?.previewAction?.(ctx);
  const idleStatus = preview
    ? `${SGR.dim}Press ${SGR.reset}${SGR.cyan}T${SGR.reset}${SGR.dim} to preview ${preview.kind === "voice" ? `${preview.agent} (${preview.voice})` : `cue "${preview.cue}"`} · R refresh resources${SGR.reset}`
    : `${SGR.dim}${ctx.devices.length} device${ctx.devices.length === 1 ? "" : "s"} · ${ctx.models.length} model${ctx.models.length === 1 ? "" : "s"} · R refresh${SGR.reset}`;

  lines.push(renderToastBar(state.toast, idleStatus, state));

  const enterLabel =
    focusedItem?.controlType === "text"
      ? "edit"
      : focusedItem?.controlType === "picker"
        ? "pick"
        : focusedItem?.controlType === "slider"
          ? "next"
          : focusedItem?.controlType === "segmented"
            ? "cycle"
            : "toggle";

  const hints: KeyHint[] = [
    { key: "Enter", label: enterLabel, priority: 0 },
    { key: "←/→", label: "adjust", priority: 1 },
    { key: "[/]", label: "section", priority: 1 },
    { key: "T", label: preview?.kind === "cue" ? "play cue" : "test voice", priority: 1 },
    { key: "R", label: "refresh", priority: 2 },
    { key: "Tab", label: "inbox", priority: 1 },
    { key: "?", label: "keys", priority: 0 },
    { key: "q", label: "quit", priority: 0 },
  ];
  lines.push(renderKeybar(hints, cols));

  return normalizeFrame(lines, cols, rows);
}
