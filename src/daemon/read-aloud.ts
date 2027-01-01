import {
  collapseAbsolutePaths,
  condenseForSpeech,
  decodeHtmlEntities,
} from "../hooks/condense.js";
import type { SpeechSegment, SummarizeConfig } from "../types.js";

const DEFAULT_MAX_CHUNK_CHARS = 450;
const MIN_CHUNK_CHARS = 40;
const DEFAULT_SUMMARY_MAX_CHARS = 900;
const MAX_SEGMENT_PAUSE_MS = 5000;
const CODE_BLOCK_OMITTED_MARKER = "___REX_VOICE_CODE_BLOCK_OMITTED___";

export interface PrepareReadAloudOptions {
  mode?: "full" | "summary";
  maxChunkChars?: number;
  summarizeConfig?: Partial<SummarizeConfig>;
  title?: string;
}

function cleanInlineMarkdown(text: string): string {
  let out = text;
  // Strip inline code backticks while preserving readable contents.
  out = out.replace(/`+([^`]+)`+/g, "$1");
  // Collapse absolute paths to basenames.
  out = collapseAbsolutePaths(out);
  // Strip inline emphasis & strikethrough while preserving snake_case.
  out = out.replace(/\*\*([^*]+)\*\*/g, "$1");
  out = out.replace(/__([^_]+)__/g, "$1");
  out = out.replace(/~~([^~]+)~~/g, "$1");
  out = out.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1");
  out = out.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  // Clean leftover empty brackets/parens from stripped URLs.
  out = out.replace(/\(\s*\)/g, " ");
  out = out.replace(/\[\s*\]/g, " ");
  // Normalize whitespace and punctuation spacing.
  out = out.replace(/\s+/g, " ").trim();
  out = out.replace(/\s+([,.;:!?])/g, "$1");
  out = out.replace(/\.{2}(?!\.)/g, ".");
  return out;
}

function cleanMarkdownToParagraphs(rawText: string): string[] {
  let text = rawText.replace(/\r\n/g, "\n");

  // Strip HTML comments before other transforms.
  text = text.replace(/<!--[\s\S]*?-->/g, "\n");

  // Replace fenced code blocks with a brief spoken note only when the block has non-empty content.
  const replaceFence = (_match: string, _fence: string, body: string): string => {
    const content = body.replace(/^[^\n]*\n?/, "").trim();
    return content.length > 0 ? `\n\n${CODE_BLOCK_OMITTED_MARKER}\n\n` : "\n\n";
  };
  text = text.replace(/(```)([\s\S]*?)```/g, replaceFence);
  text = text.replace(/(~~~)([\s\S]*?)~~~/g, replaceFence);

  // Convert markdown images ![alt](url) -> alt and links [label](url) -> label.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");

  // Strip raw URLs.
  text = text.replace(/\b(?:https?|file):\/\/[^\s<>)\]]+/gi, "");

  // Strip HTML tags and decode entities.
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeHtmlEntities(text);

  const lines = text.split("\n");
  const paragraphs: string[] = [];
  let buffer: string[] = [];

  const flushBuffer = () => {
    if (buffer.length === 0) return;
    const cleaned = cleanInlineMarkdown(buffer.join(" "));
    if (cleaned) paragraphs.push(cleaned);
    buffer = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushBuffer();
      continue;
    }

    if (trimmed === CODE_BLOCK_OMITTED_MARKER) {
      flushBuffer();
      if (paragraphs[paragraphs.length - 1] !== "Code block omitted.") {
        paragraphs.push("Code block omitted.");
      }
      continue;
    }

    // Skip horizontal rules.
    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
      flushBuffer();
      continue;
    }

    // Skip markdown table rows and separator rows.
    if (/^\|.*\|$/.test(trimmed)) continue;
    if (/^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$/.test(trimmed)) continue;

    // Strip blockquote markers.
    let line = trimmed.replace(/^(?:>\s*)+/, "").trim();
    if (!line) continue;

    // Headings get their own clean paragraph with trailing period.
    if (/^#{1,6}\s+/.test(line)) {
      flushBuffer();
      line = line.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim();
      line = cleanInlineMarkdown(line);
      if (line) {
        if (!/[.!?:-]$/.test(line)) {
          line = `${line}.`;
        }
        paragraphs.push(line);
      }
      continue;
    }

    // Bullet or ordered list items.
    if (/^(?:[-*+]|\d+[.)])\s+/.test(line)) {
      line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "").trim();
      line = line.replace(/^\[[ xX]\]\s+/, "").trim();
      if (line && !/[.!?:;]$/.test(line)) {
        line = `${line}.`;
      }
      if (line) buffer.push(line);
      continue;
    }

    buffer.push(line);
  }

  flushBuffer();
  return paragraphs;
}

function splitLongUnit(text: string, maxChunkChars: number): string[] {
  const pieces: string[] = [];
  let remaining = text.trim();

  while (remaining.length > maxChunkChars) {
    const slice = remaining.slice(0, maxChunkChars);
    // Prefer clause boundary, then whitespace.
    const clauseBreak = Math.max(
      slice.lastIndexOf("; "),
      slice.lastIndexOf(": "),
      slice.lastIndexOf(", "),
    );
    let splitAt = -1;
    if (clauseBreak >= Math.floor(maxChunkChars * 0.4)) {
      splitAt = clauseBreak + 1;
    } else {
      const spaceBreak = slice.lastIndexOf(" ");
      if (spaceBreak >= Math.floor(maxChunkChars * 0.25)) {
        splitAt = spaceBreak;
      }
    }

    if (splitAt <= 0) {
      splitAt = maxChunkChars;
    }

    const head = remaining.slice(0, splitAt).trim();
    if (head) pieces.push(head);
    remaining = remaining.slice(splitAt).trim();
  }

  if (remaining) pieces.push(remaining);
  return pieces;
}

function splitIntoSentences(paragraph: string): string[] {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];
  return trimmed
    .split(/(?<=[.!?]["')\]”’]*)\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function splitParagraphsIntoChunks(
  paragraphs: readonly string[],
  maxChunkChars: number,
): string[] {
  const chunks: string[] = [];
  let current = "";

  const appendUnit = (unit: string) => {
    if (!unit) return;
    if (!current) {
      current = unit;
      return;
    }
    if (current.length + 1 + unit.length <= maxChunkChars) {
      current = `${current} ${unit}`;
      return;
    }
    chunks.push(current);
    current = unit;
  };

  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;

    if (trimmed.length <= maxChunkChars) {
      appendUnit(trimmed);
      continue;
    }

    const sentences = splitIntoSentences(trimmed);
    for (const sentence of sentences) {
      if (sentence.length <= maxChunkChars) {
        appendUnit(sentence);
      } else {
        for (const piece of splitLongUnit(sentence, maxChunkChars)) {
          appendUnit(piece);
        }
      }
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

function normalizeForTitleMatch(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[.!?:\s]+$/g, "");
}

function prependTitleIfMissing(paragraphs: string[], title?: string): string[] {
  const cleanTitle = title ? cleanInlineMarkdown(title) : "";
  if (!cleanTitle || paragraphs.length === 0) return paragraphs;

  const formattedTitle = /[.!?:-]$/.test(cleanTitle) ? cleanTitle : `${cleanTitle}.`;
  const normalizedTitle = normalizeForTitleMatch(cleanTitle);
  const firstParagraph = paragraphs[0] ?? "";
  const normalizedFirst = normalizeForTitleMatch(firstParagraph);

  if (
    normalizedFirst === normalizedTitle ||
    normalizedFirst.startsWith(`${normalizedTitle}.`) ||
    normalizedFirst.startsWith(`${normalizedTitle}:`) ||
    normalizedFirst.startsWith(`${normalizedTitle} `)
  ) {
    return paragraphs;
  }

  return [formattedTitle, ...paragraphs];
}

export async function prepareReadAloudChunks(
  rawText: string,
  opts?: PrepareReadAloudOptions,
): Promise<string[]> {
  if (!rawText || !rawText.trim()) return [];

  const mode = opts?.mode ?? "full";
  const maxChunkChars =
    opts?.maxChunkChars !== undefined && Number.isFinite(opts.maxChunkChars)
      ? Math.max(MIN_CHUNK_CHARS, Math.floor(opts.maxChunkChars))
      : DEFAULT_MAX_CHUNK_CHARS;

  let paragraphs: string[];

  if (mode === "summary") {
    const summaryConfig: Partial<SummarizeConfig> = {
      ...(opts?.summarizeConfig ?? {}),
      maxSpokenChars: Math.max(
        opts?.summarizeConfig?.maxSpokenChars ?? DEFAULT_SUMMARY_MAX_CHARS,
        DEFAULT_SUMMARY_MAX_CHARS,
      ),
    };
    const summarized = await condenseForSpeech(rawText, summaryConfig, {
      mode: "always",
      style: "brief",
    });
    paragraphs = summarized.trim() ? [summarized.trim()] : [];
  } else {
    paragraphs = cleanMarkdownToParagraphs(rawText);
  }

  if (paragraphs.length === 0) return [];

  paragraphs = prependTitleIfMissing(paragraphs, opts?.title);
  return splitParagraphsIntoChunks(paragraphs, maxChunkChars);
}

export function normalizeSpeechSegments(
  segments: readonly SpeechSegment[],
): SpeechSegment[] {
  const result: SpeechSegment[] = [];
  for (const segment of segments) {
    const text = (segment.text ?? "").trim();
    if (!text) continue;

    const normalized: SpeechSegment = { text };

    const voice = segment.voice?.trim();
    if (voice) {
      normalized.voice = voice;
    }

    if (typeof segment.pauseMs === "number" && !Number.isNaN(segment.pauseMs)) {
      normalized.pauseMs = Math.min(
        MAX_SEGMENT_PAUSE_MS,
        Math.max(0, Math.round(segment.pauseMs)),
      );
    }

    if (segment.cue) {
      normalized.cue = segment.cue;
    }

    result.push(normalized);
  }
  return result;
}
