// Terminal styling, display-width measurement, and ANSI-safe layout primitives.

const ANSI_STRIP_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const ANSI_TOKEN_RE =
  // eslint-disable-next-line no-control-regex
  /(\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_]))/g;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const TERM = {
  altScreenOn: "\x1b[?1049h",
  altScreenOff: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  bracketedPasteOn: "\x1b[?2004h",
  bracketedPasteOff: "\x1b[?2004l",
  syncStart: "\x1b[?2026h",
  syncEnd: "\x1b[?2026l",
  home: "\x1b[H",
  clearLine: "\x1b[K",
} as const;

export const BOX = {
  tl: "╭",
  tr: "╮",
  bl: "╰",
  br: "╯",
  h: "─",
  v: "│",
  l: "├",
  r: "┤",
  t: "┬",
  b: "┴",
  x: "┼",
} as const;

let noColorOverride: boolean | undefined;

export function setNoColorOverride(value: boolean | undefined): void {
  noColorOverride = value;
}

export function isColorEnabled(): boolean {
  if (noColorOverride !== undefined) return !noColorOverride;
  return !process.env.NO_COLOR;
}

function sgr(code: string): string {
  return isColorEnabled() ? `\x1b[${code}m` : "";
}

export const SGR = {
  get reset(): string {
    return sgr("0");
  },
  get bold(): string {
    return sgr("1");
  },
  get dim(): string {
    return sgr("2");
  },
  get italic(): string {
    return sgr("3");
  },
  get underline(): string {
    return sgr("4");
  },
  get inverse(): string {
    return sgr("7");
  },
  get cyan(): string {
    return sgr("36");
  },
  get brightCyan(): string {
    return sgr("96");
  },
  get blue(): string {
    return sgr("34");
  },
  get brightBlue(): string {
    return sgr("94");
  },
  get green(): string {
    return sgr("32");
  },
  get brightGreen(): string {
    return sgr("92");
  },
  get yellow(): string {
    return sgr("33");
  },
  get red(): string {
    return sgr("31");
  },
  get magenta(): string {
    return sgr("35");
  },
  get white(): string {
    return sgr("37");
  },
  get brightWhite(): string {
    return sgr("97");
  },
  get gray(): string {
    return sgr("90");
  },
  // Subtle 256-color surface backgrounds that preserve foreground color hierarchy.
  get bgSelect(): string {
    return sgr("48;5;236");
  },
  get bgTabActive(): string {
    return sgr("48;5;24");
  },
  get bgPillActive(): string {
    return sgr("48;5;238");
  },
  get bgBannerWarn(): string {
    return sgr("48;5;58");
  },
  get bgToastError(): string {
    return sgr("48;5;52");
  },
  get bgToastSuccess(): string {
    return sgr("48;5;22");
  },
  get bgToastInfo(): string {
    return sgr("48;5;236");
  },
  get bgModal(): string {
    return sgr("48;5;235");
  },
};

export function stripAnsi(input: string): string {
  return input.replace(ANSI_STRIP_RE, "");
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
  // Combining diacritical marks and variation selectors
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true;
  }
  // Zero-width spaces / joiners / directionality marks / BOM
  if (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff
  ) {
    return true;
  }
  return false;
}

function isFullwidthCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals / symbols
    (cp >= 0x3040 && cp <= 0xa4cf) || // Hiragana, Katakana, CJK, Yi
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth ASCII
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // Emoji & pictographs
    (cp >= 0x20000 && cp <= 0x3fffd) // CJK Extension B+
  );
}

export function graphemeWidth(segment: string): number {
  if (!segment) return 0;
  let hasVisible = false;
  let hasEmojiPresentation = false;
  for (const ch of segment) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0xfe0f) {
      hasEmojiPresentation = true;
      continue;
    }
    if (isZeroWidthCodePoint(cp)) continue;
    hasVisible = true;
    if (isFullwidthCodePoint(cp)) return 2;
  }
  if (!hasVisible) return 0;
  // Emoji presentation selector (U+FE0F) on dingbats/misc symbols renders 2 cells wide
  if (hasEmojiPresentation) {
    const first = segment.codePointAt(0) ?? 0;
    if (first >= 0x2300 && first <= 0x27bf) return 2;
  }
  return 1;
}

export function visibleWidth(input: string): number {
  const plain = stripAnsi(input);
  if (!plain) return 0;
  let width = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(plain)) {
    width += graphemeWidth(segment);
  }
  return width;
}

export function truncatePlain(text: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (visibleWidth(singleLine) <= maxWidth) return singleLine;
  const ellipsisWidth = visibleWidth(ellipsis);
  if (maxWidth <= ellipsisWidth) {
    let out = "";
    let used = 0;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(singleLine)) {
      const w = graphemeWidth(segment);
      if (used + w > maxWidth) break;
      out += segment;
      used += w;
    }
    return out;
  }
  const budget = maxWidth - ellipsisWidth;
  let out = "";
  let used = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(singleLine)) {
    const w = graphemeWidth(segment);
    if (used + w > budget) break;
    out += segment;
    used += w;
  }
  return `${out}${ellipsis}`;
}

export function truncateAnsi(input: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(input) <= maxWidth) return input;

  const ellipsisWidth = visibleWidth(ellipsis);
  const useEllipsis = ellipsisWidth > 0 && maxWidth > ellipsisWidth;
  const budget = useEllipsis ? maxWidth - ellipsisWidth : maxWidth;

  const parts = input.split(ANSI_TOKEN_RE);
  let out = "";
  let used = 0;
  let sawAnsi = false;
  let truncated = false;

  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("\x1b")) {
      out += part;
      sawAnsi = true;
      continue;
    }
    for (const { segment } of GRAPHEME_SEGMENTER.segment(part)) {
      const w = graphemeWidth(segment);
      if (used + w > budget) {
        truncated = true;
        break;
      }
      out += segment;
      used += w;
    }
    if (truncated) break;
  }

  if (truncated && useEllipsis) {
    out += ellipsis;
  }
  if (sawAnsi) {
    out += SGR.reset;
  }
  return out;
}

export function slicePlainByWidth(text: string, startCol: number, endCol: number): string {
  if (endCol <= startCol) return "";
  let col = 0;
  let out = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const w = graphemeWidth(segment);
    if (col + w <= startCol) {
      col += w;
      continue;
    }
    if (col >= endCol) break;
    if (col < startCol && col + w > startCol) {
      // Split across left boundary of a wide glyph: emit a single space filler.
      out += " ";
      col += w;
      continue;
    }
    if (col + w > endCol) {
      // Wide glyph would exceed right boundary: pad with space.
      out += " ".repeat(endCol - col);
      break;
    }
    out += segment;
    col += w;
  }
  return out;
}

export function padAnsi(
  input: string,
  width: number,
  align: "left" | "right" | "center" = "left",
): string {
  if (width <= 0) return "";
  const clamped = truncateAnsi(input, width);
  const w = visibleWidth(clamped);
  const gap = Math.max(0, width - w);
  if (gap === 0) return clamped;
  if (align === "right") return `${" ".repeat(gap)}${clamped}`;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    const right = gap - left;
    return `${" ".repeat(left)}${clamped}${" ".repeat(right)}`;
  }
  return `${clamped}${" ".repeat(gap)}`;
}

export function joinLeftRight(left: string, right: string, width: number, minGap = 1): string {
  if (width <= 0) return "";
  const rightW = visibleWidth(right);
  if (rightW >= width) {
    return padAnsi(right, width);
  }
  const maxLeft = Math.max(0, width - rightW - minGap);
  const clampedLeft = maxLeft > 0 ? truncateAnsi(left, maxLeft) : "";
  const leftW = visibleWidth(clampedLeft);
  const gap = Math.max(0, width - leftW - rightW);
  return `${clampedLeft}${" ".repeat(gap)}${right}`;
}

export function rule(width: number, char = BOX.h): string {
  if (width <= 0) return "";
  return `${SGR.dim}${char.repeat(width)}${SGR.reset}`;
}

export function highlightRow(
  content: string,
  width: number,
  opts: { selected: boolean; accent?: string; bg?: string } = { selected: false },
): string {
  if (width <= 0) return "";
  const markerWidth = 1;
  const innerWidth = Math.max(0, width - markerWidth);
  const body = padAnsi(content, innerWidth);

  if (!opts.selected) {
    return ` ${body}`;
  }

  if (!isColorEnabled()) {
    return `▌${body}`;
  }

  const bg = opts.bg ?? SGR.bgSelect;
  const accent = opts.accent ?? SGR.cyan;
  // Re-apply the subtle row background after every reset inside `body`
  // so semantic foreground colors remain intact across the highlighted row.
  const tintedBody = body.replace(/\x1b\[0m/g, `${SGR.reset}${bg}`);
  return `${bg}${accent}▌${SGR.reset}${bg}${tintedBody}${SGR.reset}`;
}

export function wrapText(text: string, width: number, maxLines?: number): string[] {
  const safeWidth = Math.max(1, width);
  const limit = maxLines !== undefined ? Math.max(1, maxLines) : Number.POSITIVE_INFINITY;
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const paragraphs = normalized.split(/\n+/);
  const lines: string[] = [];
  let overflowed = false;

  const pushHardBroken = (word: string): string => {
    let chunk = "";
    let chunkW = 0;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(word)) {
      const w = graphemeWidth(segment);
      if (chunkW + w > safeWidth && chunk) {
        lines.push(chunk);
        if (lines.length >= limit) {
          overflowed = true;
          return "";
        }
        chunk = segment;
        chunkW = w;
      } else if (w <= safeWidth) {
        chunk += segment;
        chunkW += w;
      }
    }
    return chunk;
  };

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const para = paragraphs[pIdx]!.replace(/\s+/g, " ").trim();
    if (!para) continue;
    const words = para.split(" ");
    let current = "";
    let currentW = 0;

    for (let wIdx = 0; wIdx < words.length; wIdx += 1) {
      const word = words[wIdx]!;
      const wordW = visibleWidth(word);

      if (!current) {
        if (wordW <= safeWidth) {
          current = word;
          currentW = wordW;
        } else {
          current = pushHardBroken(word);
          currentW = visibleWidth(current);
          if (overflowed) break;
        }
      } else if (currentW + 1 + wordW <= safeWidth) {
        current = `${current} ${word}`;
        currentW += 1 + wordW;
      } else {
        lines.push(current);
        if (lines.length >= limit) {
          overflowed = true;
          current = "";
          break;
        }
        if (wordW <= safeWidth) {
          current = word;
          currentW = wordW;
        } else {
          current = pushHardBroken(word);
          currentW = visibleWidth(current);
          if (overflowed) break;
        }
      }
    }

    if (overflowed) break;
    if (current) {
      lines.push(current);
      if (lines.length >= limit) {
        if (pIdx < paragraphs.length - 1) overflowed = true;
        break;
      }
    }
  }

  if (overflowed && lines.length > 0) {
    const lastIdx = lines.length - 1;
    const last = lines[lastIdx]!;
    if (visibleWidth(last) >= safeWidth) {
      lines[lastIdx] = truncatePlain(last, safeWidth);
    } else {
      lines[lastIdx] = truncatePlain(`${last}…`, safeWidth);
    }
  }

  return lines.slice(0, limit);
}
