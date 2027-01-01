import { graphemeWidth, isColorEnabled, SGR, truncatePlain, visibleWidth } from "./ansi.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type KeyName =
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "tab"
  | "backtab"
  | "enter"
  | "space"
  | "backspace"
  | "delete"
  | "escape"
  | "ctrl"
  | "char"
  | "paste";

export interface KeyEvent {
  name: KeyName;
  char?: string;
  text?: string;
  raw: string;
  ctrl?: boolean;
  shift?: boolean;
}

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

function mapCsiSequence(params: string, finalByte: string, raw: string): KeyEvent | null {
  // Ignore SGR mouse events (\x1b[<...M / \x1b[<...m) and legacy X10/URXVT mouse sequences.
  if (params.startsWith("<")) return null;
  if (finalByte === "M" || finalByte === "m") return null;

  // Shift+Tab
  if (finalByte === "Z") {
    return { name: "backtab", shift: true, raw };
  }

  // Arrow keys & Home/End (including modified forms like 1;2A, 1;5C)
  switch (finalByte) {
    case "A":
      return { name: "up", raw };
    case "B":
      return { name: "down", raw };
    case "C":
      return { name: "right", raw };
    case "D":
      return { name: "left", raw };
    case "H":
      return { name: "home", raw };
    case "F":
      return { name: "end", raw };
    case "~": {
      const firstParam = params.split(";")[0] ?? "";
      switch (firstParam) {
        case "1":
        case "7":
          return { name: "home", raw };
        case "3":
          return { name: "delete", raw };
        case "4":
        case "8":
          return { name: "end", raw };
        case "5":
          return { name: "pageup", raw };
        case "6":
          return { name: "pagedown", raw };
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

function mapSs3Sequence(finalByte: string, raw: string): KeyEvent | null {
  switch (finalByte) {
    case "A":
      return { name: "up", raw };
    case "B":
      return { name: "down", raw };
    case "C":
      return { name: "right", raw };
    case "D":
      return { name: "left", raw };
    case "H":
      return { name: "home", raw };
    case "F":
      return { name: "end", raw };
    default:
      return null;
  }
}

/**
 * Stateful terminal stream parser that splits batched chunks into discrete KeyEvents,
 * handles bracketed pastes split across reads, and ignores mouse/unknown escape noise.
 */
export class KeyParser {
  private inBracketedPaste = false;
  private pasteBuffer = "";

  feed(chunk: string): KeyEvent[] {
    const events: KeyEvent[] = [];
    let i = 0;

    while (i < chunk.length) {
      if (this.inBracketedPaste) {
        const endIdx = chunk.indexOf(BRACKETED_PASTE_END, i);
        if (endIdx < 0) {
          this.pasteBuffer += chunk.slice(i);
          break;
        }
        this.pasteBuffer += chunk.slice(i, endIdx);
        this.inBracketedPaste = false;
        const pasted = this.pasteBuffer;
        this.pasteBuffer = "";
        if (pasted.length > 0) {
          events.push({
            name: "paste",
            text: pasted,
            raw: `${BRACKETED_PASTE_START}${pasted}${BRACKETED_PASTE_END}`,
          });
        }
        i = endIdx + BRACKETED_PASTE_END.length;
        continue;
      }

      if (chunk.startsWith(BRACKETED_PASTE_START, i)) {
        this.inBracketedPaste = true;
        this.pasteBuffer = "";
        i += BRACKETED_PASTE_START.length;
        continue;
      }

      const code = chunk.charCodeAt(i);

      // Escape sequence or standalone Esc
      if (code === 0x1b) {
        // Standalone ESC at end of chunk
        if (i + 1 >= chunk.length) {
          events.push({ name: "escape", raw: "\x1b" });
          i += 1;
          continue;
        }

        const next = chunk[i + 1]!;

        // CSI sequence: ESC [
        if (next === "[") {
          // Legacy X10 mouse sequence: ESC [ M <3 bytes>
          if (chunk[i + 2] === "M" && i + 5 < chunk.length) {
            i += 6;
            continue;
          }
          let j = i + 2;
          while (j < chunk.length) {
            const c = chunk.charCodeAt(j);
            if (c >= 0x40 && c <= 0x7e) {
              const raw = chunk.slice(i, j + 1);
              const params = chunk.slice(i + 2, j);
              const finalByte = chunk[j]!;
              const ev = mapCsiSequence(params, finalByte, raw);
              if (ev) events.push(ev);
              i = j + 1;
              break;
            }
            j += 1;
          }
          if (j >= chunk.length) {
            // Incomplete CSI sequence; discard remainder cleanly.
            break;
          }
          continue;
        }

        // SS3 sequence: ESC O <final>
        if (next === "O" && i + 2 < chunk.length) {
          const raw = chunk.slice(i, i + 3);
          const ev = mapSs3Sequence(chunk[i + 2]!, raw);
          if (ev) events.push(ev);
          i += 3;
          continue;
        }

        // OSC sequence: ESC ] ... (BEL or ST)
        if (next === "]") {
          let j = i + 2;
          while (j < chunk.length) {
            if (chunk.charCodeAt(j) === 0x07) {
              j += 1;
              break;
            }
            if (chunk[j] === "\x1b" && chunk[j + 1] === "\\") {
              j += 2;
              break;
            }
            j += 1;
          }
          i = j;
          continue;
        }

        // Double ESC -> emit first escape and continue parsing second
        if (next === "\x1b") {
          events.push({ name: "escape", raw: "\x1b" });
          i += 1;
          continue;
        }

        // Alt + Backspace -> treat as Ctrl+W (delete word backward)
        if (next === "\x7f" || next === "\b") {
          events.push({ name: "ctrl", char: "w", ctrl: true, raw: chunk.slice(i, i + 2) });
          i += 2;
          continue;
        }

        // Other Alt+<char>: ignore silently so escape noise doesn't leak as printable chars
        i += 2;
        continue;
      }

      // Enter (\r, \n, \r\n)
      if (code === 0x0d) {
        const raw = chunk.charCodeAt(i + 1) === 0x0a ? "\r\n" : "\r";
        events.push({ name: "enter", raw });
        i += raw.length;
        continue;
      }
      if (code === 0x0a) {
        events.push({ name: "enter", raw: "\n" });
        i += 1;
        continue;
      }

      // Tab
      if (code === 0x09) {
        events.push({ name: "tab", raw: "\t" });
        i += 1;
        continue;
      }

      // Backspace (DEL 0x7f or BS 0x08)
      if (code === 0x7f || code === 0x08) {
        events.push({ name: "backspace", raw: chunk[i]! });
        i += 1;
        continue;
      }

      // Space
      if (code === 0x20) {
        events.push({ name: "space", char: " ", raw: " " });
        i += 1;
        continue;
      }

      // Ctrl+A .. Ctrl+Z (0x01..0x1a)
      if (code >= 0x01 && code <= 0x1a) {
        const letter = String.fromCharCode(code + 96);
        events.push({ name: "ctrl", char: letter, ctrl: true, raw: chunk[i]! });
        i += 1;
        continue;
      }

      // Ignore remaining C0 control characters
      if (code < 0x20) {
        i += 1;
        continue;
      }

      // Printable UTF-8 grapheme cluster
      let runEnd = i + 1;
      while (runEnd < chunk.length) {
        const c = chunk.charCodeAt(runEnd);
        if (c < 0x20 || c === 0x7f || c === 0x20) break;
        runEnd += 1;
      }
      const run = chunk.slice(i, runEnd);
      for (const { segment } of GRAPHEME_SEGMENTER.segment(run)) {
        events.push({ name: "char", char: segment, raw: segment });
      }
      i = runEnd;
    }

    return events;
  }
}

export function parseKeyEvents(chunk: string): KeyEvent[] {
  return new KeyParser().feed(chunk);
}

function splitGraphemes(text: string): string[] {
  const out: string[] = [];
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    out.push(segment);
  }
  return out;
}

function sanitizeSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/g, "");
}

/**
 * Single-line editable text buffer with grapheme-safe cursor movement,
 * paste support, emacs-style shortcuts, and width-safe horizontal scrolling.
 */
export class TextBuffer {
  private chars: string[] = [];
  private cursorIndex = 0;

  constructor(initial = "") {
    this.setValue(initial, true);
  }

  get value(): string {
    return this.chars.join("");
  }

  get cursor(): number {
    return this.cursorIndex;
  }

  get length(): number {
    return this.chars.length;
  }

  setValue(text: string, cursorAtEnd = true): void {
    this.chars = splitGraphemes(sanitizeSingleLine(text));
    this.cursorIndex = cursorAtEnd ? this.chars.length : 0;
  }

  clear(): void {
    this.chars = [];
    this.cursorIndex = 0;
  }

  insert(text: string): void {
    const clean = sanitizeSingleLine(text);
    if (!clean) return;
    const incoming = splitGraphemes(clean);
    this.chars.splice(this.cursorIndex, 0, ...incoming);
    this.cursorIndex += incoming.length;
  }

  backspace(): boolean {
    if (this.cursorIndex <= 0) return false;
    this.chars.splice(this.cursorIndex - 1, 1);
    this.cursorIndex -= 1;
    return true;
  }

  deleteForward(): boolean {
    if (this.cursorIndex >= this.chars.length) return false;
    this.chars.splice(this.cursorIndex, 1);
    return true;
  }

  moveLeft(): boolean {
    if (this.cursorIndex <= 0) return false;
    this.cursorIndex -= 1;
    return true;
  }

  moveRight(): boolean {
    if (this.cursorIndex >= this.chars.length) return false;
    this.cursorIndex += 1;
    return true;
  }

  moveHome(): boolean {
    if (this.cursorIndex === 0) return false;
    this.cursorIndex = 0;
    return true;
  }

  moveEnd(): boolean {
    if (this.cursorIndex === this.chars.length) return false;
    this.cursorIndex = this.chars.length;
    return true;
  }

  deleteToStart(): boolean {
    if (this.cursorIndex <= 0) return false;
    this.chars.splice(0, this.cursorIndex);
    this.cursorIndex = 0;
    return true;
  }

  deleteToEnd(): boolean {
    if (this.cursorIndex >= this.chars.length) return false;
    this.chars.splice(this.cursorIndex);
    return true;
  }

  deleteWordBackward(): boolean {
    if (this.cursorIndex <= 0) return false;
    let idx = this.cursorIndex;
    while (idx > 0 && /\s/.test(this.chars[idx - 1] ?? "")) {
      idx -= 1;
    }
    while (idx > 0 && !/\s/.test(this.chars[idx - 1] ?? "")) {
      idx -= 1;
    }
    this.chars.splice(idx, this.cursorIndex - idx);
    this.cursorIndex = idx;
    return true;
  }

  handleKey(ev: KeyEvent): boolean {
    switch (ev.name) {
      case "left":
        this.moveLeft();
        return true;
      case "right":
        this.moveRight();
        return true;
      case "home":
        this.moveHome();
        return true;
      case "end":
        this.moveEnd();
        return true;
      case "backspace":
        this.backspace();
        return true;
      case "delete":
        this.deleteForward();
        return true;
      case "space":
        this.insert(" ");
        return true;
      case "char":
        if (ev.char) {
          this.insert(ev.char);
          return true;
        }
        return false;
      case "paste":
        if (ev.text) {
          this.insert(ev.text);
          return true;
        }
        return false;
      case "ctrl":
        switch (ev.char) {
          case "a":
            this.moveHome();
            return true;
          case "e":
            this.moveEnd();
            return true;
          case "u":
            this.deleteToStart();
            return true;
          case "k":
            this.deleteToEnd();
            return true;
          case "w":
            this.deleteWordBackward();
            return true;
          case "b":
            this.moveLeft();
            return true;
          case "f":
            this.moveRight();
            return true;
          case "d":
            this.deleteForward();
            return true;
          case "h":
            this.backspace();
            return true;
          default:
            return false;
        }
      default:
        return false;
    }
  }

  /**
   * Renders a horizontally scrolled viewport of the text buffer with an active cursor.
   * Guaranteed visibleWidth(result) <= width.
   */
  renderSlice(width: number, opts: { placeholder?: string; focused?: boolean } = {}): string {
    const safeWidth = Math.max(1, width);
    const focused = opts.focused !== false;
    const cursorGlyph = isColorEnabled() ? `${SGR.inverse} ${SGR.reset}` : "█";

    if (this.chars.length === 0) {
      if (!focused) {
        return opts.placeholder ? `${SGR.dim}${truncatePlain(opts.placeholder, safeWidth)}${SGR.reset}` : "";
      }
      if (safeWidth === 1) return cursorGlyph;
      const ph = opts.placeholder ? truncatePlain(opts.placeholder, safeWidth - 1) : "";
      return ph ? `${cursorGlyph}${SGR.dim}${ph}${SGR.reset}` : cursorGlyph;
    }

    // Build cell entries (each grapheme + trailing end-cursor slot when cursor is at end)
    const widths = this.chars.map((c) => Math.max(1, graphemeWidth(c)));
    const cursorAtEnd = this.cursorIndex >= this.chars.length;
    const totalContentW = widths.reduce((a, b) => a + b, 0) + (focused && cursorAtEnd ? 1 : 0);

    const renderRange = (start: number, end: number, leftEllipsis: boolean, rightEllipsis: boolean): string => {
      let out = leftEllipsis ? `${SGR.dim}‹${SGR.reset}` : "";
      for (let i = start; i < end; i += 1) {
        const ch = this.chars[i]!;
        if (focused && i === this.cursorIndex) {
          out += isColorEnabled() ? `${SGR.inverse}${ch}${SGR.reset}` : ch;
        } else {
          out += ch;
        }
      }
      if (focused && cursorAtEnd && end === this.chars.length) {
        out += cursorGlyph;
      }
      if (rightEllipsis) {
        out += `${SGR.dim}›${SGR.reset}`;
      }
      return out;
    };

    if (totalContentW <= safeWidth) {
      return renderRange(0, this.chars.length, false, false);
    }

    // Need horizontal scrolling keeping cursorIndex visible inside safeWidth
    const effectiveCursor = Math.min(this.cursorIndex, this.chars.length);
    let start = 0;
    let end = this.chars.length;

    const widthOf = (s: number, e: number): number => {
      let w = 0;
      for (let i = s; i < e; i += 1) w += widths[i] ?? 1;
      if (focused && cursorAtEnd && e === this.chars.length) w += 1;
      if (s > 0) w += 1;
      if (e < this.chars.length) w += 1;
      return w;
    };

    // Anchor window around cursor
    while (widthOf(start, end) > safeWidth) {
      const distLeft = effectiveCursor - start;
      const distRight = end - effectiveCursor;
      if (distLeft > distRight && start < effectiveCursor) {
        start += 1;
      } else if (end > effectiveCursor + (cursorAtEnd ? 0 : 1)) {
        end -= 1;
      } else if (start < effectiveCursor) {
        start += 1;
      } else {
        break;
      }
    }

    const rendered = renderRange(start, end, start > 0, end < this.chars.length);
    if (visibleWidth(rendered) <= safeWidth) {
      return rendered;
    }
    return truncatePlain(this.value, safeWidth);
  }
}
