import { spawn } from "node:child_process";
import type { SummarizeConfig } from "../types.js";

const DEFAULT_MAX_DIRECT_CHARS = 320;
const DEFAULT_MAX_SPOKEN_CHARS = 420;
const SUMMARIZER_TIMEOUT_MS = 4000;

export function extractSpokenBlock(rawText: string): string | undefined {
  const matches = Array.from(rawText.matchAll(/<spoken(?:\s[^>]*)?>([\s\S]*?)<\/spoken>/gi));
  if (matches.length === 0) return undefined;
  const parts = matches
    .map((m) => (m[1] ?? "").trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  return parts.join(" ");
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function collapseAbsolutePaths(text: string): string {
  // Windows absolute paths: C:\Users\foo\bar.ts -> bar.ts
  let out = text.replace(
    /(?<![A-Za-z0-9_])[A-Za-z]:\\(?:[^\\\s`'"()[\]{},;<>]+\\)+([^\\\s`'"()[\]{},;<>:]+)(?::\d+(?::\d+)?)?/g,
    "$1",
  );
  // POSIX & tilde absolute paths: /Users/foo/bar.ts or ~/foo/bar.ts -> bar.ts
  out = out.replace(
    /(?<![A-Za-z0-9_])(?:~\/|\/(?:[^/\s`'"()[\]{},;<>]+\/)+)([^/\s`'"()[\]{},;<>:]+)(?::\d+(?::\d+)?)?/g,
    "$1",
  );
  return out;
}

function trimToSentenceBoundary(text: string, maxChars: number): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 3) return cleaned.slice(0, Math.max(0, maxChars));

  const window = cleaned.slice(0, maxChars);

  // Look for the last sentence boundary (. ! ?) followed by whitespace or end of window.
  let bestSentenceEnd = -1;
  const sentenceRegex = /[.!?](?=\s|$)/g;
  let match: RegExpExecArray | null;
  while ((match = sentenceRegex.exec(window)) !== null) {
    bestSentenceEnd = match.index + 1;
  }

  const minAcceptable = Math.floor(maxChars * 0.35);
  if (bestSentenceEnd >= minAcceptable) {
    return window.slice(0, bestSentenceEnd).trim();
  }

  // Also check if the character right at `maxChars` is whitespace and `window` ends with sentence punctuation.
  if (/[.!?]$/.test(window) && (cleaned[maxChars] === undefined || /\s/.test(cleaned[maxChars]!))) {
    return window.trim();
  }

  // Fallback to a clean word/clause boundary.
  const slice = cleaned.slice(0, maxChars - 1);
  const lastBreak = Math.max(
    slice.lastIndexOf(" "),
    slice.lastIndexOf(","),
    slice.lastIndexOf(";"),
    slice.lastIndexOf(":"),
  );
  if (lastBreak >= Math.floor(maxChars * 0.4)) {
    return `${slice.slice(0, lastBreak).replace(/[,;:\s]+$/, "")}…`;
  }
  return `${slice.trimEnd()}…`;
}

function isHeavilyCodeDense(rawText: string): boolean {
  const fencedMatches = Array.from(rawText.matchAll(/(```|~~~)[\s\S]*?\1/g));
  if (fencedMatches.length >= 2) return true;
  if (fencedMatches.length === 0) return false;
  const codeChars = fencedMatches.reduce((sum, m) => sum + m[0].length, 0);
  return rawText.length > 0 && codeChars / rawText.length >= 0.35;
}

export function condenseForSpeechDeterministic(
  rawText: string,
  maxSpokenChars = DEFAULT_MAX_SPOKEN_CHARS,
): string {
  if (!rawText || !rawText.trim()) return "";

  const spoken = extractSpokenBlock(rawText);
  if (spoken !== undefined) {
    return spoken;
  }

  let text = rawText.replace(/\r\n/g, "\n");
  const hadCodeBlocks = /(```|~~~)[\s\S]*?\1/.test(text);

  // Strip fenced code blocks (both ``` and ~~~).
  text = text.replace(/```[^\n]*\n[\s\S]*?```/g, "\n");
  text = text.replace(/~~~[^\n]*\n[\s\S]*?~~~/g, "\n");
  // Handle single-line or unclosed trailing code fences.
  text = text.replace(/```[\s\S]*?```/g, " ");
  text = text.replace(/~~~[\s\S]*?~~~/g, " ");

  // Convert markdown images ![alt](url) -> alt (if non-empty) and links [label](url) -> label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Strip raw URLs (http/https/file/mailto).
  text = text.replace(/\b(?:https?|file):\/\/[^\s<>)\]]+/gi, "");

  // Strip HTML tags and decode entities.
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeHtmlEntities(text);

  // Process line-by-line to strip tables, horizontal rules, headings, blockquotes, and list markers.
  const rawLines = text.split("\n");
  const keptLines: string[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Skip horizontal rules.
    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) continue;

    // Skip markdown table rows & separator rows.
    if (/^\|.*\|$/.test(trimmed)) continue;
    if (/^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/.test(trimmed)) continue;

    let line = trimmed;

    // Strip blockquote markers.
    line = line.replace(/^(?:>\s*)+/, "");

    // Strip ATX headings and ensure a clean pause after heading text.
    const isHeading = /^#{1,6}\s+/.test(line);
    if (isHeading) {
      line = line.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim();
      if (line && !/[.!?:-]$/.test(line)) {
        line = `${line}.`;
      }
    } else {
      // Strip bullet or ordered list markers.
      const isList = /^(?:[-*+]|\d+[.)])\s+/.test(line);
      if (isList) {
        line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
        // Strip markdown task checkboxes like [x] or [ ].
        line = line.replace(/^\[[ xX]\]\s+/, "").trim();
        if (line && !/[.!?:;]$/.test(line)) {
          line = `${line}.`;
        }
      }
    }

    if (line) keptLines.push(line);
  }

  text = keptLines.join(" ");

  // Strip inline code backticks (preserving contents so filenames/identifiers stay readable).
  text = text.replace(/`+([^`]+)`+/g, "$1");

  // Collapse absolute file paths (/Users/.../foo/bar.ts -> bar.ts).
  text = collapseAbsolutePaths(text);

  // Strip inline emphasis / strikethrough while preserving underscores inside snake_case identifiers.
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1");
  text = text.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");

  // Clean up leftover empty parens/brackets from stripped URLs.
  text = text.replace(/\(\s*\)/g, " ");
  text = text.replace(/\[\s*\]/g, " ");

  // Normalize whitespace and punctuation spacing.
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/\s+([,.;:!?])/g, "$1");
  text = text.replace(/\.{2}(?!\.)/g, ".");

  if (!text && hadCodeBlocks) {
    return "Done. Check the terminal for the code output.";
  }

  return trimToSentenceBoundary(text, maxSpokenChars);
}

async function runExternalSummarizer(command: string, rawText: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let child;
    try {
      child = spawn(command, {
        shell: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      finish(undefined);
      return;
    }

    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error.
      }
      finish(undefined);
    }, SUMMARIZER_TIMEOUT_MS);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });

    child.on("error", () => {
      clearTimeout(timer);
      finish(undefined);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const output = Buffer.concat(chunks).toString("utf8").trim();
      finish(output.length > 0 ? output : undefined);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if summarizer exits before consuming stdin.
    });
    child.stdin.end(rawText, "utf8");
  });
}

export async function condenseForSpeech(
  rawText: string,
  config?: Partial<SummarizeConfig>,
): Promise<string> {
  if (!rawText || !rawText.trim()) return "";

  const spoken = extractSpokenBlock(rawText);
  if (spoken !== undefined) {
    return spoken;
  }

  const maxDirectChars = config?.maxDirectChars ?? DEFAULT_MAX_DIRECT_CHARS;
  const maxSpokenChars = config?.maxSpokenChars ?? DEFAULT_MAX_SPOKEN_CHARS;
  const command = config?.command?.trim();

  if (command && (rawText.length > maxDirectChars || isHeavilyCodeDense(rawText))) {
    const summarized = await runExternalSummarizer(command, rawText);
    if (summarized) {
      const normalized = summarized.replace(/\s+/g, " ").trim();
      if (normalized.length > 0) {
        return trimToSentenceBoundary(normalized, maxSpokenChars);
      }
    }
  }

  return condenseForSpeechDeterministic(rawText, maxSpokenChars);
}
