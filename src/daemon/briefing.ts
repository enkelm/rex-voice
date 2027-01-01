import { basename } from "node:path";
import { callSummarizerLlm, trimToSentenceBoundary } from "../hooks/condense.js";
import type { ClipRecord, SummarizeConfig } from "../types.js";

const MAX_BRIEFING_CHARS = 900;
const MAX_DIGEST_INPUT_CHARS = 4800;
const MAX_CLIP_EXCERPT_CHARS = 280;

export const BRIEFING_SYSTEM_PROMPT =
  "You are giving a brief spoken standup catchup of recent coding agent updates. Combine them into 2 to 5 natural spoken sentences grouped by project. Drop IDs, file paths, and repetition. Plain spoken text only.";

function extractProjectName(cwd?: string): string | undefined {
  const trimmed = cwd?.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/\\/g, "/");
  const name = basename(normalized);
  if (!name || name === "." || name === "/") return undefined;
  return name;
}

function formatRelativeAge(createdAt: string, nowMs = Date.now()): string {
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.round(diffSec / 3600)}h ago`;
  return `${Math.round(diffSec / 86_400)}d ago`;
}

function ensureSentencePunctuation(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (/[.!?]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

interface ProjectGroup {
  project?: string;
  clips: ClipRecord[];
}

function groupClipsByProject(clips: readonly ClipRecord[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const clip of clips) {
    if (!clip.text || !clip.text.trim()) continue;
    const project = extractProjectName(clip.cwd);
    const key = project ?? "";
    let group = groups.get(key);
    if (!group) {
      group = { project, clips: [] };
      groups.set(key, group);
    }
    group.clips.push(clip);
  }
  return Array.from(groups.values());
}

function buildBriefingDigestInput(groups: readonly ProjectGroup[], nowMs = Date.now()): string {
  const sections: string[] = [];
  let totalChars = 0;

  for (const group of groups) {
    const header = `Project: ${group.project ?? "general"}`;
    const lines: string[] = [header];

    for (const clip of group.clips) {
      const age = formatRelativeAge(clip.createdAt, nowMs);
      const meta = [clip.agent || "agent", clip.status, age].filter(Boolean).join(", ");
      const excerpt = trimToSentenceBoundary(
        clip.text.replace(/\s+/g, " ").trim(),
        MAX_CLIP_EXCERPT_CHARS,
      );
      if (!excerpt) continue;
      lines.push(`- [${meta}]: ${excerpt}`);
    }

    if (lines.length === 1) continue;
    const section = lines.join("\n");
    if (totalChars + section.length + 2 > MAX_DIGEST_INPUT_CHARS) {
      const remaining = MAX_DIGEST_INPUT_CHARS - totalChars;
      if (remaining > header.length + 30) {
        sections.push(`${section.slice(0, remaining)}\n[truncated]`);
      }
      break;
    }
    sections.push(section);
    totalChars += section.length + 2;
  }

  return sections.join("\n\n");
}

export function buildDeterministicBriefing(
  clips: readonly ClipRecord[],
  maxChars = MAX_BRIEFING_CHARS,
): string {
  const groups = groupClipsByProject(clips);
  const validCount = groups.reduce((sum, g) => sum + g.clips.length, 0);
  if (validCount === 0) return "";

  const header =
    validCount === 1 ? "Catchup with 1 update." : `Catchup across ${validCount} updates.`;
  const parts: string[] = [header];

  for (const group of groups) {
    // Group messages by agent within the project, preserving first-seen order.
    const byAgent = new Map<string, string[]>();
    for (const clip of group.clips) {
      const agent = clip.agent?.trim() || "agent";
      const sentence = ensureSentencePunctuation(clip.text.replace(/\s+/g, " "));
      if (!sentence) continue;
      const list = byAgent.get(agent) ?? [];
      list.push(sentence);
      byAgent.set(agent, list);
    }

    const agentEntries = Array.from(byAgent.entries()).map(
      ([agent, messages]) => `${agent}: ${messages.join(" ")}`,
    );
    if (agentEntries.length === 0) continue;

    if (group.project) {
      parts.push(`In ${group.project}, ${agentEntries.join(" ")}`);
    } else {
      parts.push(agentEntries.join(" "));
    }
  }

  return trimToSentenceBoundary(parts.join(" "), maxChars);
}

export async function generateBriefingText(
  clips: readonly ClipRecord[],
  summarizeConfig?: Partial<SummarizeConfig>,
): Promise<string> {
  if (clips.length === 0) return "";

  const groups = groupClipsByProject(clips);
  if (groups.length === 0) return "";

  const hasSummarizer = Boolean(
    summarizeConfig?.command?.trim() ||
      (summarizeConfig?.url?.trim() && summarizeConfig?.model?.trim()),
  );

  if (hasSummarizer && summarizeConfig) {
    const digestInput = buildBriefingDigestInput(groups);
    if (digestInput) {
      const summarized = await callSummarizerLlm(
        summarizeConfig,
        BRIEFING_SYSTEM_PROMPT,
        `Recent agent updates:\n\n${digestInput}`,
        { maxTokens: 320 },
      );
      if (summarized) {
        return trimToSentenceBoundary(summarized, MAX_BRIEFING_CHARS);
      }
    }
  }

  return buildDeterministicBriefing(clips, MAX_BRIEFING_CHARS);
}
