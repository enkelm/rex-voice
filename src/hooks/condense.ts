import { spawn } from "node:child_process";
import type { CondenseMode, SpeakStyle, SummarizeConfig } from "../types.js";

const DEFAULT_MAX_DIRECT_CHARS = 320;
const DEFAULT_MAX_SPOKEN_CHARS = 420;
const DEFAULT_ALERT_MAX_SPOKEN_CHARS = 180;
const DEFAULT_BRIEF_MAX_SPOKEN_CHARS = 600;
const DEFAULT_SUMMARIZER_TIMEOUT_MS = 8000;
const MAX_LLM_INPUT_CHARS = 6000;

export const DEFAULT_VOICE_MEMO_PROMPT = [
  "Rewrite the coding assistant's message as a brief, natural spoken voice memo for text-to-speech.",
  "Guidelines:",
  "- 1 to 3 short, conversational sentences covering the main result and any question or decision needed from the user.",
  "- Speak like a human teammate leaving a quick voice note: drop all IDs, hashes, filenames, paths, ports, PIDs, flags, config keys, and code identifiers. Refer to things casually in plain English.",
  "- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
  "",
  "Example input:",
  "Updated `src/daemon/engine.ts` (`pid 84577`, `127.0.0.1:47821`) and ran test clip `my6idnt6-72a08fb9` with `forceSpeak: true` via [rex-voice-play](file:///Users/a/bin/rex-voice-play). Because `mode` is `auto`, Stop hooks archive as `unheard`. Want me to switch to `mode: on`?",
  "Example output:",
  "The audio test worked and played cleanly through your speakers. Automatic replies are still set to archive silently when you're away. Want me to switch it so replies play out loud locally?",
].join("\n");

export const DEFAULT_ALERT_PROMPT = [
  "Rewrite the message as an ultra-short, urgency-first spoken alert for text-to-speech.",
  "Guidelines:",
  "- Exactly 1 short sentence, under 180 characters.",
  "- Lead with the critical status or action needed (e.g., \"Build failed on auth tests.\" or \"PR ready for review.\").",
  "- Drop all IDs, hashes, filenames, paths, ports, PIDs, flags, config keys, and code identifiers.",
  "- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
].join("\n");

export const DEFAULT_BRIEF_PROMPT = [
  "Rewrite the message as a crisp spoken status digest for text-to-speech.",
  "Guidelines:",
  "- 2 to 4 clear, natural spoken sentences summarizing the key findings, changes, or status from logs, diffs, or reports.",
  "- Drop raw IDs, hashes, full file paths, ports, PIDs, and formatting noise; refer to components in plain English.",
  "- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
].join("\n");

export function extractSpokenBlock(rawText: string): string | undefined {
  const matches = Array.from(rawText.matchAll(/<spoken(?:\s[^>]*)?>([\s\S]*?)<\/spoken>/gi));
  if (matches.length === 0) return undefined;
  const parts = matches
    .map((m) => (m[1] ?? "").trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  return parts.join(" ");
}

export function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

export function collapseAbsolutePaths(text: string): string {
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

export function trimToSentenceBoundary(text: string, maxChars: number): string {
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

const TECHNICAL_ARTIFACT_PATTERNS: readonly RegExp[] = [
  /`/, // inline code or fences
  /\[[^\]]+\]\([^)]+\)/, // markdown links
  /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|.*\|)/, // headings, lists, tables
  /\*\*[^*]+\*\*/, // bold markdown
  /\b(?:https?|file):\/\//i, // URLs
  /(?:~\/|\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/, // POSIX/tilde paths
  /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|toml|md|sh|py|swift|rs|go|lua|luau|cfg|conf|plist|wav|mp3|log|txt|env|sql|css|html)\b/i, // filenames with extensions
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, // UUIDs
  /\b[a-z0-9]{6,}-[0-9a-f]{6,}\b/i, // clip / run IDs (e.g. my6idnt6-72a08fb9)
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/i, // hex hashes
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/, // IP / host:port
  /\bpid[\s:=#]+\d+\b/i, // process IDs
  /(?:^|\s)--[a-z0-9][a-z0-9-]*/i, // CLI flags
  /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/i, // snake_case / ENV_VAR identifiers
];

export function needsVoiceRewrite(
  rawText: string,
  maxDirectChars = DEFAULT_MAX_DIRECT_CHARS,
): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (trimmed.length > maxDirectChars) return true;
  if (trimmed.includes("\n")) return true;
  if (isHeavilyCodeDense(trimmed)) return true;
  return TECHNICAL_ARTIFACT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

export function cleanLlmVoiceOutput(raw: string): string {
  const unwrapQuotes = (value: string): string => {
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      return value.slice(1, -1).trim();
    }
    return value;
  };

  let out = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/gi, " ")
    .trim();

  out = unwrapQuotes(out);
  out = out.replace(
    /^(?:here(?:'s| is) (?:the |a )?(?:short )?(?:spoken )?(?:voice memo|summary)[^:]*:\s*|(?:voice memo|summary):\s*)/i,
    "",
  );
  out = unwrapQuotes(out);

  out = out
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  return out;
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

async function runExternalSummarizer(
  command: string,
  rawText: string,
  timeoutMs = DEFAULT_SUMMARIZER_TIMEOUT_MS,
): Promise<string | undefined> {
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
    }, timeoutMs);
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

function extractChatCompletionText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown };
  const content = first?.message?.content ?? first?.text;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join(" ");
    return text || undefined;
  }
  return undefined;
}

export interface CallSummarizerOptions {
  maxTokens?: number;
  timeoutMs?: number;
}

export async function callSummarizerLlm(
  config: Partial<SummarizeConfig>,
  systemPrompt: string,
  userContent: string,
  opts?: CallSummarizerOptions,
): Promise<string | undefined> {
  const timeoutMs =
    opts?.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : config.timeoutMs && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? config.timeoutMs
        : DEFAULT_SUMMARIZER_TIMEOUT_MS;
  const maxTokens =
    opts?.maxTokens && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
      ? Math.round(opts.maxTokens)
      : 180;

  const command = config.command?.trim();
  if (command) {
    const summarized = await runExternalSummarizer(command, userContent, timeoutMs);
    if (summarized) {
      const cleaned = cleanLlmVoiceOutput(summarized);
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }

  const url = config.url?.trim();
  const model = config.model?.trim();
  if (!url || !model) return undefined;

  const endpoint = resolveChatCompletionsUrl(url);
  const boundedInput =
    userContent.length > MAX_LLM_INPUT_CHARS
      ? `${userContent.slice(0, MAX_LLM_INPUT_CHARS)}\n[truncated]`
      : userContent;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (config.apiKey?.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: maxTokens,
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: boundedInput },
        ],
      }),
    });

    if (!res.ok) return undefined;
    const data = (await res.json()) as unknown;
    const content = extractChatCompletionText(data);
    if (!content) return undefined;
    const cleaned = cleanLlmVoiceOutput(content);
    return cleaned.length > 0 ? cleaned : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export interface CondenseOptions {
  mode?: CondenseMode;
  style?: SpeakStyle;
}

function defaultPromptForStyle(style: SpeakStyle): string {
  if (style === "alert") return DEFAULT_ALERT_PROMPT;
  if (style === "brief") return DEFAULT_BRIEF_PROMPT;
  return DEFAULT_VOICE_MEMO_PROMPT;
}

function defaultMaxTokensForStyle(style: SpeakStyle): number {
  if (style === "alert") return 90;
  if (style === "brief") return 280;
  return 180;
}

function resolveMaxSpokenChars(style: SpeakStyle, config?: Partial<SummarizeConfig>): number {
  const configured = config?.maxSpokenChars;
  if (style === "alert") {
    return configured !== undefined
      ? Math.min(configured, DEFAULT_ALERT_MAX_SPOKEN_CHARS)
      : DEFAULT_ALERT_MAX_SPOKEN_CHARS;
  }
  if (style === "brief") {
    return configured !== undefined
      ? Math.max(configured, DEFAULT_BRIEF_MAX_SPOKEN_CHARS)
      : DEFAULT_BRIEF_MAX_SPOKEN_CHARS;
  }
  return configured ?? DEFAULT_MAX_SPOKEN_CHARS;
}

function formatUserPromptForStyle(style: SpeakStyle, rawText: string): string {
  if (style === "alert") {
    return `Rewrite this message as a single urgent spoken alert:\n\n${rawText}`;
  }
  if (style === "brief") {
    return `Rewrite this message as a concise spoken status digest:\n\n${rawText}`;
  }
  return `Rewrite this assistant reply as a short spoken voice memo:\n\n${rawText}`;
}

export async function condenseForSpeech(
  rawText: string,
  config?: Partial<SummarizeConfig>,
  opts?: CondenseOptions,
): Promise<string> {
  if (!rawText || !rawText.trim()) return "";

  const mode: CondenseMode = opts?.mode ?? "auto";
  const style: SpeakStyle = opts?.style ?? "memo";

  if (mode === "never") {
    return rawText.trim();
  }

  const spoken = extractSpokenBlock(rawText);
  if (spoken !== undefined) {
    return spoken;
  }

  if (style === "verbatim") {
    return rawText.trim();
  }

  const maxDirectChars = config?.maxDirectChars ?? DEFAULT_MAX_DIRECT_CHARS;
  const maxSpokenChars = resolveMaxSpokenChars(style, config);
  const effectiveMaxDirectChars =
    style === "alert" ? Math.min(maxDirectChars, maxSpokenChars) : maxDirectChars;

  const shouldSummarize =
    mode === "always" || needsVoiceRewrite(rawText, effectiveMaxDirectChars);

  if (shouldSummarize && config) {
    const hasSummarizer = Boolean(
      config.command?.trim() || (config.url?.trim() && config.model?.trim()),
    );
    if (hasSummarizer) {
      const systemPrompt = config.prompt?.trim() || defaultPromptForStyle(style);
      const userContent = formatUserPromptForStyle(style, rawText);
      const summarized = await callSummarizerLlm(config, systemPrompt, userContent, {
        maxTokens: defaultMaxTokensForStyle(style),
      });
      if (summarized) {
        return trimToSentenceBoundary(summarized, maxSpokenChars);
      }
    }
  }

  return condenseForSpeechDeterministic(rawText, maxSpokenChars);
}
