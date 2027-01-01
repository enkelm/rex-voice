import { readFile } from "node:fs/promises";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Lazily reads and caches parsed JSONL/JSON transcript entries by path so a
 * single hook invocation never reads or parses the same transcript file twice.
 */
export class TranscriptReader {
  private readonly cache = new Map<string, unknown[]>();

  async read(transcriptPath: string): Promise<unknown[]> {
    const trimmed = transcriptPath.trim();
    if (!trimmed) return [];
    const cached = this.cache.get(trimmed);
    if (cached !== undefined) {
      return cached;
    }
    const entries = await readTranscriptEntries(trimmed);
    this.cache.set(trimmed, entries);
    return entries;
  }
}

export async function readTranscriptEntries(transcriptPath: string): Promise<unknown[]> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, "utf8");
  } catch {
    return [];
  }

  const entries: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed) as unknown);
    } catch {
      continue;
    }
  }
  if (entries.length > 0) {
    return entries;
  }

  try {
    const whole = JSON.parse(raw) as unknown;
    if (Array.isArray(whole)) {
      return whole;
    }
    if (isRecord(whole)) {
      const list = whole.messages ?? whole.entries ?? whole.steps;
      if (Array.isArray(list)) {
        return list;
      }
      return [whole];
    }
  } catch {
    return [];
  }

  return [];
}

function isAssistantRole(value: unknown): boolean {
  return value === "assistant" || value === "model";
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item.trim()) parts.push(item.trim());
      continue;
    }
    if (!isRecord(item)) continue;
    if (item.thought === true) continue;
    const blockType = item.type;
    if (
      blockType === "thinking" ||
      blockType === "reasoning" ||
      blockType === "tool_use" ||
      blockType === "tool_call" ||
      blockType === "toolCall" ||
      blockType === "tool_result"
    ) {
      continue;
    }
    if (
      typeof item.text === "string" &&
      (blockType === undefined || blockType === "text" || blockType === "output_text")
    ) {
      if (item.text.trim()) parts.push(item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

export function extractAssistantTextFromEntry(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined;

  if (entry.type === "assistant.message" && isRecord(entry.data)) {
    const text = extractTextFromContent(entry.data.content ?? entry.data.text);
    if (text) return text;
  }

  if (isRecord(entry.message)) {
    const msg = entry.message;
    if (isAssistantRole(msg.role) || entry.type === "assistant") {
      const text = extractTextFromContent(msg.content ?? msg.parts ?? msg.text);
      if (text) return text;
    }
  }

  if (isRecord(entry.payload)) {
    const payload = entry.payload;
    if (payload.type === "agent_message" && typeof payload.message === "string") {
      const trimmed = payload.message.trim();
      if (trimmed) return trimmed;
    }
    if (isAssistantRole(payload.role)) {
      const text = extractTextFromContent(payload.content ?? payload.parts ?? payload.text);
      if (text) return text;
    }
  }

  if (isRecord(entry.item)) {
    const item = entry.item;
    if (item.type === "agent_message" || isAssistantRole(item.role)) {
      const text = extractTextFromContent(item.text ?? item.content);
      if (text) return text;
    }
  }

  if (isRecord(entry.plannerResponse)) {
    const text = extractTextFromContent(
      entry.plannerResponse.modifiedResponse ?? entry.plannerResponse.response,
    );
    if (text) return text;
  }

  if (entry.type === "PLANNER_RESPONSE") {
    const text = extractTextFromContent(entry.content ?? entry.response);
    if (text) return text;
    return undefined;
  }

  if (
    isAssistantRole(entry.role) ||
    isAssistantRole(entry.author) ||
    entry.type === "assistant" ||
    entry.type === "model" ||
    entry.type === "agent_message" ||
    entry.type === "agent_response"
  ) {
    const text = extractTextFromContent(
      entry.content ?? entry.parts ?? entry.text ?? entry.message ?? entry.response,
    );
    if (text) return text;
  }

  return undefined;
}

export function extractLastAssistant(entries: readonly unknown[]): {
  text: string;
  entry?: Record<string, unknown>;
} {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const text = extractAssistantTextFromEntry(entry);
    if (text) {
      return { text, entry: isRecord(entry) ? entry : undefined };
    }
  }
  return { text: "" };
}

export async function extractAssistantFromTranscript(transcriptPath: string): Promise<string> {
  const entries = await readTranscriptEntries(transcriptPath);
  return extractLastAssistant(entries).text;
}
