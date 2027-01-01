import { statSync } from "node:fs";
import { basename } from "node:path";
import type { ClipRecord } from "../types.js";

const MAX_SNIPPET_TITLE_CHARS = 80;
const MAX_RAW_EXCERPT_CHARS = 600;

export interface PodcastFeedOptions {
  baseUrl: string;
  title?: string;
  description?: string;
  link?: string;
}

export function escapeXml(value: string): string {
  // Strip illegal XML 1.0 control characters before entity escaping.
  const sanitized = value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  return sanitized
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatItunesDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "00:00";
  }
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    const hh = String(hours).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

function projectFromCwd(cwd?: string): string | undefined {
  const trimmed = cwd?.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return undefined;
  const name = basename(trimmed.replace(/\\/g, "/"));
  if (!name || name === "." || name === "/") return undefined;
  return name;
}

function resolveClipTitle(clip: ClipRecord): string {
  if (clip.title?.trim()) {
    return clip.title.trim();
  }
  const project = projectFromCwd(clip.cwd);
  const agent = clip.agent?.trim();
  if (agent && project) {
    return `${agent} — ${project}`;
  }
  const snippet = clip.text.replace(/\s+/g, " ").trim();
  if (snippet) {
    return snippet.length > MAX_SNIPPET_TITLE_CHARS
      ? `${snippet.slice(0, MAX_SNIPPET_TITLE_CHARS - 1).trimEnd()}…`
      : snippet;
  }
  return agent || clip.id;
}

function resolveClipDescription(clip: ClipRecord): string {
  const spoken = clip.text.trim();
  const raw = clip.rawText?.trim();
  if (!raw || raw === spoken) {
    return spoken;
  }
  const excerpt =
    raw.length > MAX_RAW_EXCERPT_CHARS
      ? `${raw.slice(0, MAX_RAW_EXCERPT_CHARS - 1).trimEnd()}…`
      : raw;
  return spoken ? `${spoken}\n\n${excerpt}` : excerpt;
}

function safeAudioByteLength(audioPath?: string): number {
  if (!audioPath) return 0;
  try {
    const st = statSync(audioPath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function formatPubDate(createdAt: string): string {
  const parsed = Date.parse(createdAt);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toUTCString();
  }
  return new Date(0).toUTCString();
}

export function renderPodcastFeedXml(
  clips: readonly ClipRecord[],
  opts: PodcastFeedOptions,
): string {
  const baseUrl = opts.baseUrl.trim().replace(/\/+$/, "");
  const channelTitle = opts.title?.trim() || "Rex Voice";
  const channelDescription =
    opts.description?.trim() || "Spoken updates and briefings from Rex coding agents.";
  const channelLink = opts.link?.trim() || baseUrl;

  const eligibleClips = clips.filter(
    (clip) => Boolean(clip.audioPath?.trim()) && clip.status !== "failed",
  );

  const itemsXml = eligibleClips.map((clip) => {
    const title = resolveClipTitle(clip);
    const description = resolveClipDescription(clip);
    const pubDate = formatPubDate(clip.createdAt);
    const audioUrl = `${baseUrl}/clips/${encodeURIComponent(clip.id)}/audio`;
    const byteLength = safeAudioByteLength(clip.audioPath);
    const mimeType = clip.mimeType?.trim() || "audio/wav";
    const duration = formatItunesDuration(clip.durationMs);

    return [
      "    <item>",
      `      <title>${escapeXml(title)}</title>`,
      `      <guid isPermaLink="false">${escapeXml(clip.id)}</guid>`,
      `      <pubDate>${escapeXml(pubDate)}</pubDate>`,
      `      <description>${escapeXml(description)}</description>`,
      `      <enclosure url="${escapeXml(audioUrl)}" length="${byteLength}" type="${escapeXml(mimeType)}"/>`,
      `      <itunes:duration>${escapeXml(duration)}</itunes:duration>`,
      "    </item>",
    ].join("\n");
  });

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">',
    "  <channel>",
    `    <title>${escapeXml(channelTitle)}</title>`,
    `    <link>${escapeXml(channelLink)}</link>`,
    `    <description>${escapeXml(channelDescription)}</description>`,
    ...itemsXml,
    "  </channel>",
    "</rss>",
    "",
  ];

  return lines.join("\n");
}
