import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  extractLastAssistant,
  extractTextFromContent,
  isRecord,
  type TranscriptReader,
} from "./transcript.js";

export type StopHookKind = "agy-stop" | "claude-stop" | "codex-stop" | "pi-stop";

export interface SubagentInfo {
  detectedBy: string;
  parentId?: string;
  role?: string;
  reportText?: string;
}

export interface ParsedHookTurn {
  kind: StopHookKind;
  agent: string;
  rawText: string;
  turnKey: string;
  sessionId?: string;
  cwd?: string;
  isSubagent?: boolean;
  subagent?: SubagentInfo;
}

export interface HarnessAdapter {
  readonly kind: StopHookKind;
  readonly agent: string;
  extract(
    payload: Record<string, unknown>,
    reader: TranscriptReader,
  ): Promise<ParsedHookTurn | null>;
}

/**
 * Returns the substantive subagent report when extracted by a harness adapter
 * (e.g. Antigravity `send_message`), otherwise the turn's raw assistant text.
 */
export function getEffectiveTurnText(turn: ParsedHookTurn | null | undefined): string {
  if (!turn) return "";
  const report = turn.subagent?.reportText?.trim();
  if (report) return report;
  return turn.rawText.trim();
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

function extractPayloadSubagent(payload: Record<string, unknown>): SubagentInfo | undefined {
  const parentId = firstNonEmptyString(payload, [
    "parentConversationId",
    "parent_conversation_id",
    "parentSessionId",
    "parent_session_id",
    "parentThreadId",
    "parent_thread_id",
  ]);
  const role = firstNonEmptyString(payload, [
    "subagentRole",
    "subagent_role",
    "subagentType",
    "subagent_type",
    "agentType",
    "agent_type",
  ]);
  const agentId = firstNonEmptyString(payload, ["agentId", "agent_id"]);
  const hookEvent = firstNonEmptyString(payload, ["hookEventName", "hook_event_name"]);
  const isSubagentStop = hookEvent?.toLowerCase() === "subagentstop";
  const isSubagentBool = payload.isSubagent === true || payload.is_subagent === true;

  if (!isSubagentStop && !isSubagentBool && !parentId && !agentId && !role) {
    return undefined;
  }

  return {
    detectedBy: isSubagentStop ? "payload-subagent-stop" : "payload",
    ...(parentId ? { parentId } : {}),
    ...(role ? { role } : {}),
  };
}

function mergeSubagentInfo(
  primary: SubagentInfo | undefined,
  secondary: SubagentInfo | undefined,
): SubagentInfo | undefined {
  if (!primary && !secondary) return undefined;
  if (!primary) return secondary ? { ...secondary } : undefined;
  if (!secondary) return { ...primary };
  return {
    detectedBy: primary.detectedBy || secondary.detectedBy,
    ...(primary.parentId || secondary.parentId
      ? { parentId: primary.parentId || secondary.parentId }
      : {}),
    ...(primary.role || secondary.role ? { role: primary.role || secondary.role } : {}),
    ...(primary.reportText || secondary.reportText
      ? { reportText: primary.reportText || secondary.reportText }
      : {}),
  };
}

function buildTurnKey(
  kind: StopHookKind,
  payload: Record<string, unknown>,
  sessionId: string | undefined,
  textForHash: string,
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
    .update(`${kind}\0${sessionId ?? ""}\0${textForHash}`)
    .digest("hex")
    .slice(0, 16);
  return `${kind}:${sessionId ?? "default"}:${digest}`;
}

function finalizeTurn(params: {
  kind: StopHookKind;
  agent: string;
  payload: Record<string, unknown>;
  sessionId?: string;
  cwd?: string;
  rawText?: string;
  subagent?: SubagentInfo;
}): ParsedHookTurn | null {
  const rawText = params.rawText?.trim() || params.subagent?.reportText?.trim() || "";
  if (!rawText) return null;

  const turn: ParsedHookTurn = {
    kind: params.kind,
    agent: params.agent,
    rawText,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    isSubagent: Boolean(params.subagent),
    ...(params.subagent ? { subagent: params.subagent } : {}),
    turnKey: "",
  };
  turn.turnKey = buildTurnKey(params.kind, params.payload, params.sessionId, getEffectiveTurnText(turn));
  return turn;
}

// --- Antigravity adapter ---

const AGY_SENDER_RE = /sender=([^\s\]>]+)/;
const AGY_TRUNCATED_RE = /(?:\r?\n|\\r?\\n)?<truncated \d+ bytes>\s*$/;

function decodeAgyToolArg(raw: string): { decoded: string; needsFull: boolean } {
  let trimmed = raw.trim();
  if (!trimmed) return { decoded: "", needsFull: false };

  let needsFull = false;
  if (AGY_TRUNCATED_RE.test(trimmed)) {
    needsFull = true;
    trimmed = trimmed.replace(AGY_TRUNCATED_RE, "").trim();
  }

  if (trimmed.startsWith('"')) {
    needsFull = true;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") {
        return { decoded: parsed.trim(), needsFull };
      }
    } catch {
      // Truncated JSON-quoted string (missing closing quote): strip quotes and unescape common sequences.
    }
    const body = trimmed.replace(/^"/, "").replace(/"$/, "");
    const decoded = body
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .trim();
    return { decoded, needsFull: true };
  }

  return { decoded: trimmed, needsFull };
}

function inspectAgySubagentDispatch(entries: readonly unknown[]): SubagentInfo | undefined {
  let sawUserInput = false;
  let sawSubagentDispatch = false;
  let senderId: string | undefined;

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
        if (!senderId) {
          const match = content.match(AGY_SENDER_RE);
          if (match?.[1]) {
            senderId = match[1].trim();
          }
        }
      }
    }
  }

  if (sawUserInput || !sawSubagentDispatch) {
    return undefined;
  }

  return {
    detectedBy: "agy-transcript",
    ...(senderId ? { parentId: senderId } : {}),
  };
}

function extractAgySendMessageReport(entries: readonly unknown[]): {
  reportText?: string;
  recipient?: string;
  needsFull: boolean;
} {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!isRecord(entry)) continue;
    // Stop at the current turn boundary so stale send_message calls from prior turns are ignored.
    if (
      entry.type === "SYSTEM_MESSAGE" ||
      entry.source === "SYSTEM" ||
      entry.type === "USER_INPUT" ||
      entry.source === "USER_EXPLICIT" ||
      entry.role === "user"
    ) {
      break;
    }
    if (!Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0) continue;
    for (let j = entry.tool_calls.length - 1; j >= 0; j -= 1) {
      const tc = entry.tool_calls[j];
      if (!isRecord(tc) || tc.name !== "send_message" || !isRecord(tc.args)) continue;
      const rawMsg = firstNonEmptyString(tc.args, ["Message", "message"]);
      if (!rawMsg) continue;
      const { decoded: msg, needsFull } = decodeAgyToolArg(rawMsg);
      if (!msg) continue;
      const rawRecip = firstNonEmptyString(tc.args, ["Recipient", "recipient"]);
      const recip = rawRecip ? decodeAgyToolArg(rawRecip).decoded : undefined;
      return {
        reportText: msg,
        ...(recip ? { recipient: recip } : {}),
        needsFull,
      };
    }
  }
  return { needsFull: false };
}

const agyAdapter: HarnessAdapter = {
  kind: "agy-stop",
  agent: "agy",
  async extract(payload, reader) {
    if (payload.fullyIdle === false) return null;
    const sessionId = firstNonEmptyString(payload, [
      "conversationId",
      "conversation_id",
      "sessionId",
      "session_id",
    ]);
    const cwd = extractPayloadCwd(payload);
    const transcriptPath = firstNonEmptyString(payload, ["transcriptPath", "transcript_path"]);
    let rawText = firstNonEmptyString(payload, [
      "lastAssistantMessage",
      "last_assistant_message",
      "assistantText",
      "response",
      "message",
    ]);
    let subagent = extractPayloadSubagent(payload);

    if (transcriptPath) {
      const entries = await reader.read(transcriptPath);
      if (!rawText) {
        rawText = extractLastAssistant(entries).text || undefined;
      }
      const transcriptSub = inspectAgySubagentDispatch(entries);
      subagent = mergeSubagentInfo(subagent, transcriptSub);

      if (subagent) {
        let { reportText, recipient, needsFull } = extractAgySendMessageReport(entries);
        if (needsFull && basename(transcriptPath) === "transcript.jsonl") {
          const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
          const fullEntries = await reader.read(fullPath);
          if (fullEntries.length > 0) {
            const fullExtracted = extractAgySendMessageReport(fullEntries);
            if (fullExtracted.reportText) {
              reportText = fullExtracted.reportText;
              if (fullExtracted.recipient) {
                recipient = fullExtracted.recipient;
              }
            }
          }
        }
        if (reportText) {
          subagent.reportText = reportText;
        }
        if (!subagent.parentId && recipient) {
          subagent.parentId = recipient;
        }
      }
    }

    return finalizeTurn({
      kind: "agy-stop",
      agent: "agy",
      payload,
      sessionId,
      cwd,
      rawText,
      subagent,
    });
  },
};

// --- Claude Code adapter ---

function inspectClaudeTranscript(
  entries: readonly unknown[],
  lastEntry?: Record<string, unknown>,
): { subagent?: SubagentInfo; cwd?: string } {
  let sawSidechain = false;
  let sawMainChain = false;
  let cwd: string | undefined;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!isRecord(entry)) continue;
    if (!cwd) {
      cwd = firstNonEmptyString(entry, ["cwd"]);
    }
    if (typeof entry.isSidechain === "boolean") {
      if (entry.isSidechain) {
        sawSidechain = true;
      } else {
        sawMainChain = true;
      }
    }
  }

  const lastIsSidechain = lastEntry?.isSidechain === true;
  if (lastIsSidechain || (sawSidechain && !sawMainChain)) {
    const role = lastEntry
      ? firstNonEmptyString(lastEntry, ["agentType", "agent_type", "subagentType", "subagent_type"])
      : undefined;
    return {
      subagent: {
        detectedBy: "claude-sidechain",
        ...(role ? { role } : {}),
      },
      cwd,
    };
  }
  return { cwd };
}

const claudeAdapter: HarnessAdapter = {
  kind: "claude-stop",
  agent: "claude",
  async extract(payload, reader) {
    const sessionId = firstNonEmptyString(payload, ["session_id", "sessionId"]);
    let cwd = extractPayloadCwd(payload);
    const transcriptPath = firstNonEmptyString(payload, [
      "agent_transcript_path",
      "agentTranscriptPath",
      "transcript_path",
      "transcriptPath",
    ]);
    let rawText = firstNonEmptyString(payload, ["last_assistant_message", "lastAssistantMessage"]);
    let subagent = extractPayloadSubagent(payload);

    if (transcriptPath) {
      const entries = await reader.read(transcriptPath);
      const { text: lastText, entry: lastEntry } = extractLastAssistant(entries);
      if (!rawText && lastText) {
        rawText = lastText;
      }
      const inspected = inspectClaudeTranscript(entries, lastEntry);
      subagent = mergeSubagentInfo(subagent, inspected.subagent);
      if (!cwd && inspected.cwd) {
        cwd = inspected.cwd;
      }
    }

    return finalizeTurn({
      kind: "claude-stop",
      agent: "claude",
      payload,
      sessionId,
      cwd,
      rawText,
      subagent,
    });
  },
};

// --- Codex adapter ---

function inspectCodexSessionMeta(entries: readonly unknown[]): {
  subagent?: SubagentInfo;
  cwd?: string;
} {
  let subagent: SubagentInfo | undefined;
  let cwd: string | undefined;

  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "session_meta" || !isRecord(entry.payload)) {
      continue;
    }
    const pl = entry.payload;
    if (!cwd) {
      cwd = firstNonEmptyString(pl, ["cwd"]);
    }
    const forkedFrom = firstNonEmptyString(pl, ["forked_from_id", "forkedFromId"]);
    const src = pl.source;

    if (typeof src === "string") {
      if (src.trim().toLowerCase() === "subagent") {
        subagent = {
          detectedBy: "codex-session-meta",
          ...(forkedFrom ? { parentId: forkedFrom } : {}),
        };
      }
    } else if (isRecord(src) && "subagent" in src) {
      const rawSub = src.subagent;
      let parentId: string | undefined;
      let role: string | undefined;
      if (typeof rawSub === "string") {
        role = rawSub.trim() || undefined;
      } else if (isRecord(rawSub)) {
        const spawn = isRecord(rawSub.thread_spawn) ? rawSub.thread_spawn : rawSub;
        parentId = firstNonEmptyString(spawn, ["parent_thread_id", "parentThreadId"]);
        role = firstNonEmptyString(spawn, [
          "agent_role",
          "agentRole",
          "agent_nickname",
          "agentNickname",
          "role",
        ]);
      }
      if (!parentId && forkedFrom) {
        parentId = forkedFrom;
      }
      subagent = {
        detectedBy: "codex-session-meta",
        ...(parentId ? { parentId } : {}),
        ...(role ? { role } : {}),
      };
    }

    if (subagent && cwd) break;
  }

  return { subagent, cwd };
}

const codexAdapter: HarnessAdapter = {
  kind: "codex-stop",
  agent: "codex",
  async extract(payload, reader) {
    const sessionId = firstNonEmptyString(payload, [
      "session_id",
      "thread_id",
      "thread-id",
      "sessionId",
      "threadId",
    ]);
    let cwd = extractPayloadCwd(payload);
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
    let subagent = extractPayloadSubagent(payload);

    if (transcriptPath) {
      const entries = await reader.read(transcriptPath);
      if (!rawText) {
        rawText = extractLastAssistant(entries).text || undefined;
      }
      const inspected = inspectCodexSessionMeta(entries);
      subagent = mergeSubagentInfo(subagent, inspected.subagent);
      if (!cwd && inspected.cwd) {
        cwd = inspected.cwd;
      }
    }

    return finalizeTurn({
      kind: "codex-stop",
      agent: "codex",
      payload,
      sessionId,
      cwd,
      rawText,
      subagent,
    });
  },
};

// --- Pi adapter ---

function inspectPiSessionHeader(entries: readonly unknown[]): {
  subagent?: SubagentInfo;
  cwd?: string;
} {
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "session") continue;
    const cwd = firstNonEmptyString(entry, ["cwd"]);
    // Pi sets parentSession on interactive /fork sessions too, so only treat
    // explicit subagent flags in the session header as subagents.
    const isSub = entry.isSubagent === true || entry.is_subagent === true;
    if (isSub) {
      const parentId = firstNonEmptyString(entry, ["parentSession", "parent_session"]);
      const role = firstNonEmptyString(entry, ["subagentRole", "subagent_role"]);
      return {
        subagent: {
          detectedBy: "pi-session-meta",
          ...(parentId ? { parentId } : {}),
          ...(role ? { role } : {}),
        },
        cwd,
      };
    }
    return { cwd };
  }
  return {};
}

const piAdapter: HarnessAdapter = {
  kind: "pi-stop",
  agent: "pi",
  async extract(payload, reader) {
    const sessionId = firstNonEmptyString(payload, ["session_id", "sessionId"]);
    let cwd = extractPayloadCwd(payload);
    const transcriptPath = firstNonEmptyString(payload, ["transcript_path", "transcriptPath"]);
    let rawText = firstNonEmptyString(payload, [
      "last_assistant_message",
      "lastAssistantMessage",
      "assistantText",
      "text",
      "message",
    ]);
    let subagent = extractPayloadSubagent(payload);

    if (transcriptPath) {
      const entries = await reader.read(transcriptPath);
      if (!rawText) {
        rawText = extractLastAssistant(entries).text || undefined;
      }
      const inspected = inspectPiSessionHeader(entries);
      subagent = mergeSubagentInfo(subagent, inspected.subagent);
      if (!cwd && inspected.cwd) {
        cwd = inspected.cwd;
      }
    }

    return finalizeTurn({
      kind: "pi-stop",
      agent: "pi",
      payload,
      sessionId,
      cwd,
      rawText,
      subagent,
    });
  },
};

export const HARNESS_ADAPTERS: Record<StopHookKind, HarnessAdapter> = {
  "agy-stop": agyAdapter,
  "claude-stop": claudeAdapter,
  "codex-stop": codexAdapter,
  "pi-stop": piAdapter,
};

export function adapterForKind(kind: StopHookKind): HarnessAdapter {
  return HARNESS_ADAPTERS[kind] ?? piAdapter;
}
