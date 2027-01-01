import {
  BOX,
  isColorEnabled,
  joinLeftRight,
  padAnsi,
  SGR,
  slicePlainByWidth,
  stripAnsi,
  TERM,
  truncateAnsi,
  visibleWidth,
} from "./ansi.js";

/**
 * Normalizes a rendered frame to an exact rows x cols grid.
 * Every line is strictly clamped to visibleWidth <= cols with ANSI reset safety.
 */
export function normalizeFrame(lines: readonly string[], cols: number, rows: number): string[] {
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const out: string[] = new Array<string>(safeRows);

  for (let i = 0; i < safeRows; i += 1) {
    const raw = lines[i] ?? "";
    const clamped = visibleWidth(raw) > safeCols ? truncateAnsi(raw, safeCols) : raw;
    out[i] = clamped.includes("\x1b") ? `${clamped}${SGR.reset}` : clamped;
  }

  return out;
}

/**
 * Produces a single flicker-free write payload using DEC Synchronized Output (?2026),
 * cursor-home positioning, line-by-line erase-to-EOL (\x1b[K), and no trailing newline
 * on the final row so the terminal never scrolls.
 */
export function serializeFrame(lines: readonly string[], cols: number, rows: number): string {
  const normalized = normalizeFrame(lines, cols, rows);
  const body = normalized.map((line) => `${line}${TERM.clearLine}`).join("\n");
  return `${TERM.syncStart}${TERM.home}${body}${TERM.syncEnd}`;
}

export interface ModalBoxOptions {
  subtitle?: string;
  borderColor?: string;
  titleColor?: string;
  maxHeight?: number;
}

/**
 * Builds a centered rounded-border modal box whose every line has exact visibleWidth === boxWidth.
 */
export function buildModalBox(
  title: string,
  bodyLines: readonly string[],
  footerHint: string,
  boxWidth: number,
  opts: ModalBoxOptions = {},
): string[] {
  const w = Math.max(16, boxWidth);
  const innerW = w - 2; // inside │ ... │
  const contentW = Math.max(1, innerW - 2); // 1-space padding on each side

  const border = opts.borderColor ?? SGR.cyan;
  const titleStyle = opts.titleColor ?? `${SGR.bold}${SGR.brightWhite}`;
  const bg = isColorEnabled() ? SGR.bgModal : "";
  const resetBg = bg ? `${SGR.reset}${bg}` : SGR.reset;

  const paintInner = (text: string): string => {
    const padded = padAnsi(text, contentW);
    if (!bg) return `${border}${BOX.v}${SGR.reset} ${padded} ${border}${BOX.v}${SGR.reset}`;
    const tinted = padded.replace(/\x1b\[0m/g, resetBg);
    return `${border}${BOX.v}${SGR.reset}${bg} ${tinted} ${SGR.reset}${border}${BOX.v}${SGR.reset}`;
  };

  // Top border: ╭─ Title ─── subtitle ─╮
  const titleText = ` ${titleStyle}${truncateAnsi(title, Math.max(4, innerW - 4))}${SGR.reset} `;
  const subtitleText = opts.subtitle
    ? ` ${SGR.dim}${truncateAnsi(opts.subtitle, Math.max(4, Math.floor(innerW * 0.35)))}${SGR.reset} `
    : "";

  const titleW = visibleWidth(titleText);
  const subW = visibleWidth(subtitleText);
  const showSub = Boolean(subtitleText) && titleW + subW + 3 <= innerW;

  let topLine: string;
  if (showSub) {
    const fill = Math.max(1, innerW - 1 - titleW - subW - 1);
    topLine =
      `${border}${BOX.tl}${BOX.h}${SGR.reset}` +
      titleText +
      `${border}${BOX.h.repeat(fill)}${SGR.reset}` +
      subtitleText +
      `${border}${BOX.h}${BOX.tr}${SGR.reset}`;
  } else {
    const fill = Math.max(0, innerW - 1 - titleW);
    topLine =
      `${border}${BOX.tl}${BOX.h}${SGR.reset}` +
      titleText +
      `${border}${BOX.h.repeat(fill)}${BOX.tr}${SGR.reset}`;
  }

  const maxBody =
    opts.maxHeight !== undefined ? Math.max(1, opts.maxHeight - 4) : bodyLines.length;
  const visibleBody = bodyLines.slice(0, maxBody);

  const lines: string[] = [padAnsi(topLine, w)];
  for (const line of visibleBody) {
    lines.push(paintInner(line));
  }

  // Divider before footer hint
  lines.push(`${border}${BOX.l}${BOX.h.repeat(innerW)}${BOX.r}${SGR.reset}`);

  // Footer hint row
  const hintLine = joinLeftRight(`${SGR.dim}${footerHint}${SGR.reset}`, "", contentW, 0);
  lines.push(paintInner(hintLine));

  // Bottom border
  lines.push(`${border}${BOX.bl}${BOX.h.repeat(innerW)}${BOX.br}${SGR.reset}`);

  return lines.map((line) => padAnsi(line, w));
}

/**
 * Composites a modal box centered over a dimmed background frame while maintaining
 * exact rows x cols dimensions and zero ANSI corruption.
 */
export function compositeModal(
  baseLines: readonly string[],
  modalLines: readonly string[],
  cols: number,
  rows: number,
): string[] {
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const bgNormalized = normalizeFrame(baseLines, safeCols, safeRows);

  if (modalLines.length === 0) return bgNormalized;

  const visibleModal = modalLines.slice(0, safeRows);
  const modalHeight = visibleModal.length;
  const modalWidth = Math.min(
    safeCols,
    visibleModal.reduce((max, line) => Math.max(max, visibleWidth(line)), 0),
  );

  const top = Math.max(0, Math.floor((safeRows - modalHeight) / 2));
  const left = Math.max(0, Math.floor((safeCols - modalWidth) / 2));
  const right = left + modalWidth;

  const out: string[] = new Array<string>(safeRows);
  for (let y = 0; y < safeRows; y += 1) {
    const plainBg = padAnsi(stripAnsi(bgNormalized[y] ?? ""), safeCols);
    const modalIdx = y - top;
    if (modalIdx < 0 || modalIdx >= modalHeight) {
      out[y] = `${SGR.dim}${plainBg}${SGR.reset}`;
      continue;
    }

    const leftBg = left > 0 ? slicePlainByWidth(plainBg, 0, left) : "";
    const rightBg = right < safeCols ? slicePlainByWidth(plainBg, right, safeCols) : "";
    const modalRow = padAnsi(visibleModal[modalIdx] ?? "", modalWidth);

    const leftPart = leftBg ? `${SGR.dim}${leftBg}${SGR.reset}` : "";
    const rightPart = rightBg ? `${SGR.dim}${rightBg}${SGR.reset}` : "";
    out[y] = `${leftPart}${modalRow}${rightPart}`;
  }

  return normalizeFrame(out, safeCols, safeRows);
}
