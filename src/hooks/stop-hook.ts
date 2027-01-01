import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isWorkerPane } from "../audio/rex-probe.js";
import { loadConfig } from "../config.js";
import { VoiceDaemonClient } from "../daemon/client.js";
import { loadProjectConfig, mergeSummarizeConfig } from "../project-config.js";
import type { RexVoiceConfig, SpeakRequest, SpeakResponse } from "../types.js";
import { condenseForSpeech } from "./condense.js";

export type StopHookKind = "agy-stop" | "claude-stop" | "codex-stop" | "pi-stop";

export interface ParsedHookTurn {
  kind: StopHookKind;
  agent: string;
  rawText: string;
  turnKey: string;
  sessionId?: string;
  cwd?: string;
  isSubagent?: boolean;
}

export interface StopHookClient {
  ensureDaemon(opts?: { timeoutMs?: number }): Promise<boolean>;
  speak(req: SpeakRequest, timeoutMs?: number): Promise<SpeakResponse>;
}

export interface RunStopHookOptions {
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  config?: RexVoiceConfig;
  client?: StopHookClient;
}

export interface RunStopHookResult {
  spoken: boolean;
  reason?: string;
  clipId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "0" && trimmed !== "false" && trimmed !== "no";
}

export function isWorkerPaneEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isWorkerPane(env);
}

export function isSubagentAllowedEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnv(env.REX_VOICE_ALLOW_SUBAGENT) || isTruthyEnv(env.REX_VOICE_ALLOW_WORKER);
}

function extractPayloadCwd(payload: Record<string, unknown>): string | undefined {
  const direct = firstNonEmptyString(payload, ["cwd", "workingDirectory", "working_directory"]);
  if (direct) return direct;
  for (const key of ["workspacePaths", "workspace_paths"] as const) {
    const val = payload[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim().length > 0) {
          return item.trim();
        }
      }
    }
  }
  return undefined;
}

function isSubagentPayload(payload: Record<string, unknown>): boolean {
  const hookEvent = firstNonEmptyString(payload, ["hookEventName", "hook_event_name"]);
  if (hookEvent && hookEvent.toLowerCase() === "subagentstop") {
    return true;
  }
  if (payload.isSubagent === true || payload.is_subagent === true) {
    return true;
  }
  return Boolean(
    firstNonEmptyString(payload, [
      "parentConversationId",
      "parent_conversation_id",
      "parentSessionId",
      "parent_session_id",
      "agentId",
      "agent_id",
      "subagentType",
      "subagent_type",
      "subagentRole",
      "subagent_role",
    ]),
  );
}

function firstNonEmptyString(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = payload[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function isAssistantRole(value: unknown): boolean {
  return value === "assistant" || value === "model";
}

function extractTextFromContent(content: unknown): string {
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

function extractAssistantTextFromEntry(entry: unknown): string | undefined {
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

interface TranscriptInspection {
  lastAssistant: string;
  isSubagent: boolean;
}

function inspectTranscriptEntries(entries: unknown[]): TranscriptInspection {
  let sawUserInput = false;
  let sawSubagentDispatch = false;

  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.type === "USER_INPUT" || entry.source === "USER_EXPLICIT" || entry.role === "user") {
      sawUserInput = true;
      break;
    }
    if (entry.type === "SYSTEM_MESSAGE" || entry.source === "SYSTEM") {
      const content = extractTextFromContent(entry.content ?? entry.text ?? entry.message);
      if (content.includes("[Message]") && content.includes("sender=")) {
        sawSubagentDispatch = true;
      }
    }
  }

  let lastAssistant = "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const text = extractAssistantTextFromEntry(entries[i]);
    if (text) {
      lastAssistant = text;
      break;
    }
  }

  return {
    lastAssistant,
    isSubagent: !sawUserInput && sawSubagentDispatch,
  };
}

async function inspectTranscriptFile(transcriptPath: string): Promise<TranscriptInspection> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, "utf8");
  } catch {
    return { lastAssistant: "", isSubagent: false };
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
    return inspectTranscriptEntries(entries);
  }

  try {
    const whole = JSON.parse(raw) as unknown;
    if (Array.isArray(whole)) {
      return inspectTranscriptEntries(whole);
    }
    if (isRecord(whole)) {
      const list = whole.messages ?? whole.entries ?? whole.steps;
      if (Array.isArray(list)) {
        return inspectTranscriptEntries(list);
      }
      return inspectTranscriptEntries([whole]);
    }
  } catch {
    return { lastAssistant: "", isSubagent: false };
  }

  return { lastAssistant: "", isSubagent: false };
}

export async function extractAssistantFromTranscript(transcriptPath: string): Promise<string> {
  return (await inspectTranscriptFile(transcriptPath)).lastAssistant;
}

function parsePayload(stdinText: string): Record<string, unknown> {
  const trimmed = stdinText.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function buildTurnKey(
  kind: StopHookKind,
  payload: Record<string, unknown>,
  sessionId: string | undefined,
  rawText: string,
): string {
  const explicitTurnId = firstNonEmptyString(payload, [
    "turnKey",
    "turn_key",
    "turnId",
    "turn_id",
    "messageId",
    "message_id",
  ]);
  if (explicitTurnId) {
    return `${kind}:${sessionId ?? "default"}:${explicitTurnId}`;
  }
  const digest = createHash("sha256")
    .update(`${kind}\0${sessionId ?? ""}\0${rawText}`)
    .digest("hex")
    .slice(0, 16);
  return `${kind}:${sessionId ?? "default"}:${digest}`;
}

export async function parseStopHookInput(
  kind: StopHookKind,
  stdinText: string,
): Promise<ParsedHookTurn | null> {
  const payload = parsePayload(stdinText);
  const payloadCwd = extractPayloadCwd(payload);
  const payloadSubagent = isSubagentPayload(payload);

  if (kind === "agy-stop") {
    if (payload.fullyIdle === false) return null;
    const sessionId = firstNonEmptyString(payload, [
      "conversationId",
      "conversation_id",
      "sessionId",
      "session_id",
    ]);
    const transcriptPath = firstNonEmptyString(payload, ["transcriptPath", "transcript_path"]);
    let rawText = firstNonEmptyString(payload, [
      "lastAssistantMessage",
      "last_assistant_message",
      "assistantText",
      "response",
      "message",
    ]);
    let isSubagent = payloadSubagent;
    if (transcriptPath && (!rawText || !isSubagent)) {
      const inspected = await inspectTranscriptFile(transcriptPath);
      if (!rawText && inspected.lastAssistant) {
        rawText = inspected.lastAssistant;
      }
      if (inspected.isSubagent) {
        isSubagent = true;
      }
    }
    if (!rawText) return null;
    return {
      kind,
      agent: "agy",
      rawText,
      sessionId,
      cwd: payloadCwd,
      isSubagent,
      turnKey: buildTurnKey(kind, payload, sessionId, rawText),
    };
  }

  if (kind === "claude-stop") {
    const sessionId = firstNonEmptyString(payload, ["session_id", "sessionId"]);
    const transcriptPath = firstNonEmptyString(payload, ["transcript_path", "transcriptPath"]);
    let rawText = firstNonEmptyString(payload, ["last_assistant_message", "lastAssistantMessage"]);
    if (!rawText && transcriptPath) {
      rawText = (await extractAssistantFromTranscript(transcriptPath)) || undefined;
    }
    if (!rawText) return null;
    return {
      kind,
      agent: "claude",
      rawText,
      sessionId,
      cwd: payloadCwd,
      isSubagent: payloadSubagent,
      turnKey: buildTurnKey(kind, payload, sessionId, rawText),
    };
  }

  if (kind === "codex-stop") {
    const sessionId = firstNonEmptyString(payload, [
      "session_id",
      "thread_id",
      "thread-id",
      "sessionId",
      "threadId",
    ]);
    const transcriptPath = firstNonEmptyString(payload, [
      "transcript_path",
      "rollout_path",
      "transcriptPath",
      "rolloutPath",
    ]);
    let rawText = firstNonEmptyString(payload, [
      "last_assistant_message",
      "last-assistant-message",
      "lastAssistantMessage",
      "message",
    ]);
    if (!rawText && transcriptPath) {
      rawText = (await extractAssistantFromTranscript(transcriptPath)) || undefined;
    }
    if (!rawText) return null;
    return {
      kind,
      agent: "codex",
      rawText,
      sessionId,
      cwd: payloadCwd,
      isSubagent: payloadSubagent,
      turnKey: buildTurnKey(kind, payload, sessionId, rawText),
    };
  }

  // pi-stop
  const sessionId = firstNonEmptyString(payload, ["session_id", "sessionId"]);
  const transcriptPath = firstNonEmptyString(payload, ["transcript_path", "transcriptPath"]);
  let rawText = firstNonEmptyString(payload, [
    "last_assistant_message",
    "lastAssistantMessage",
    "assistantText",
    "text",
    "message",
  ]);
  if (!rawText && transcriptPath) {
    rawText = (await extractAssistantFromTranscript(transcriptPath)) || undefined;
  }
  if (!rawText) return null;
  return {
    kind,
    agent: "pi",
    rawText,
    sessionId,
    cwd: payloadCwd,
    isSubagent: payloadSubagent,
    turnKey: buildTurnKey(kind, payload, sessionId, rawText),
  };
}

async function readStdin(timeoutMs = 2000): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

export async function runStopHook(
  kind: StopHookKind,
  opts: RunStopHookOptions = {},
): Promise<RunStopHookResult> {
  try {
    const env = opts.env ?? process.env;
    if (isWorkerPaneEnv(env)) {
      return { spoken: false, reason: "worker-pane" };
    }

    const stdinText = opts.stdinText !== undefined ? opts.stdinText : await readStdin();
    const parsed = await parseStopHookInput(kind, stdinText);
    if (!parsed) {
      return { spoken: false, reason: "no-assistant-text" };
    }
    if (parsed.isSubagent && !isSubagentAllowedEnv(env)) {
      return { spoken: false, reason: "subagent" };
    }

    const cwd = parsed.cwd ?? opts.cwd ?? process.cwd();
    const config = opts.config ?? loadConfig();
    const projectConfig = loadProjectConfig(cwd);
    const summarizeConfig = mergeSummarizeConfig(config.summarize, projectConfig);
    const spokenText = await condenseForSpeech(parsed.rawText, summarizeConfig, {
      mode: projectConfig.condense,
      style: projectConfig.style,
    });
    if (!spokenText) {
      return { spoken: false, reason: "empty-condensed-text" };
    }

    const client = opts.client ?? new VoiceDaemonClient(config);
    const ready = await client.ensureDaemon({ timeoutMs: 3000 });
    if (!ready) {
      return { spoken: false, reason: "daemon-unreachable" };
    }

    const rawText = projectConfig.persistRawText === false ? undefined : parsed.rawText;

    const response = await client.speak(
      {
        text: spokenText,
        ...(rawText !== undefined ? { rawText } : {}),
        agent: parsed.agent,
        source: "hook",
        condense: "never",
        turnKey: parsed.turnKey,
        sessionId: env.REX_SESSION?.trim() || undefined,
        blockId: env.REX_BLOCK?.trim() || undefined,
        cwd,
      },
      10_000,
    );

    if (response.skipped) {
      return { spoken: false, reason: response.reason ?? "skipped", clipId: response.clip.id || undefined };
    }
    return { spoken: true, clipId: response.clip.id };
  } catch {
    // Stop hooks must never fail or block the host coding agent.
    return { spoken: false, reason: "error" };
  }
}
