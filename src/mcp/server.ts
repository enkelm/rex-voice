import type { Readable, Writable } from "node:stream";
import { CUE_NAMES, isValidCueName } from "../audio/cues.js";
import type {
  AskRequest,
  AskResponse,
  BriefingRequest,
  BriefingResponse,
  ClipRecord,
  ClipStatus,
  CondenseMode,
  CueRequest,
  CueResponse,
  DaemonHealth,
  PresenceSnapshot,
  PromptRecord,
  PromptStatus,
  ReadRequest,
  ReadResponse,
  SpeakPriority,
  SpeakRequest,
  SpeakResponse,
  SpeakStyle,
  SpeechSegment,
  VoiceMode,
} from "../types.js";

export interface McpDaemonClient {
  ensureDaemon?(): Promise<boolean>;
  health(): Promise<DaemonHealth | null>;
  presence?(): Promise<PresenceSnapshot & { ok: boolean }>;
  speak(req: SpeakRequest): Promise<SpeakResponse>;
  playCue?(req: CueRequest): Promise<CueResponse>;
  briefing?(req?: BriefingRequest): Promise<BriefingResponse>;
  read?(req: ReadRequest): Promise<ReadResponse>;
  ask?(req: AskRequest): Promise<AskResponse>;
  listPrompts?(filter?: { status?: PromptStatus; limit?: number }): Promise<PromptRecord[]>;
  respondPrompt?(
    id: string,
    answer: string,
    answeredBy?: string,
  ): Promise<{ ok: boolean; prompt: PromptRecord }>;
  listClips(filter?: { limit?: number; status?: ClipStatus; agent?: string }): Promise<ClipRecord[]>;
  replay(clipId?: string): Promise<{ ok: boolean; clip?: ClipRecord }>;
  stop(): Promise<{ ok: boolean; stopped: boolean; cleared: number }>;
  skip(): Promise<{ ok: boolean; skipped: boolean; clipId?: string }>;
  mute(): Promise<{ ok: boolean; muted: boolean }>;
  unmute(): Promise<{ ok: boolean; muted: boolean }>;
  setMode(
    mode: VoiceMode,
    blockId?: string,
  ): Promise<{ ok: boolean; mode: VoiceMode; paneModes: Record<string, VoiceMode> }>;
  catchup(): Promise<{ ok: boolean; queued: number; clipIds: string[] }>;
}

export interface McpServerOptions {
  daemon: McpDaemonClient;
  input?: Readable;
  output?: Writable;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

type FramingMode = "newline" | "content-length";

const SERVER_INFO = {
  name: "rex-voice",
  version: "0.2.1",
};

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const SEGMENT_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", description: "Spoken text for this segment." },
    voice: { type: "string", description: "Optional voice override for this segment." },
    pauseMs: { type: "number", description: "Optional silence in milliseconds after this segment." },
    cue: {
      type: "string",
      enum: [...CUE_NAMES],
      description: "Optional earcon played before this segment.",
    },
  },
  required: ["text"],
};

const TOOLS = [
  {
    name: "voice_reply",
    description:
      "Speak a short, natural voice summary to the user through rex-voice and archive it as a replayable clip.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Natural, concise spoken text to read aloud (optional when segments is provided).",
        },
        agent: {
          type: "string",
          description: "Agent identifier (e.g. claude, codex, pi, agy).",
        },
        voice: {
          type: "string",
          description: "Optional voice name override.",
        },
        priority: {
          type: "string",
          enum: ["ambient", "normal", "high", "urgent"],
          description: "Queue priority; 'high' jumps to front, 'urgent' preempts active playback.",
        },
        condense: {
          type: "string",
          enum: ["auto", "always", "never"],
          description: "Daemon-side speech condensing mode.",
        },
        style: {
          type: "string",
          enum: ["memo", "alert", "brief", "verbatim"],
          description: "Spoken rewriting style when condensing is active.",
        },
        cue: {
          type: "string",
          enum: [...CUE_NAMES],
          description: "Optional earcon prepended before speech.",
        },
        replaceKey: {
          type: "string",
          description: "Coalesce key; replaces any queued clip sharing the same key.",
        },
        ttlMs: {
          type: "number",
          description: "Drop from live playback if queued longer than ttlMs milliseconds.",
        },
        segments: {
          type: "array",
          items: SEGMENT_SCHEMA,
          description: "Multi-segment or multi-voice sequence concatenated into one clip.",
        },
        autoplay: {
          type: "boolean",
          description: "Whether to play automatically after synthesis (default true).",
        },
        forceSpeak: {
          type: "boolean",
          description: "Play locally even if Rex Speaker is not streaming.",
        },
        turnKey: {
          type: "string",
          description: "Optional turn deduplication key to prevent Stop hook double-speaking.",
        },
      },
    },
  },
  {
    name: "voice_cue",
    description: "Play a short non-speech audio earcon (info, success, warn, error, prompt, done).",
    inputSchema: {
      type: "object",
      properties: {
        cue: {
          type: "string",
          enum: [...CUE_NAMES],
          description: "Earcon name to play.",
        },
        forcePlay: {
          type: "boolean",
          description: "Play locally even when muted or away.",
        },
      },
      required: ["cue"],
    },
  },
  {
    name: "voice_briefing",
    description: "Synthesize one spoken catchup recap of unheard clips.",
    inputSchema: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: "Filter unheard clips by agent name.",
        },
        project: {
          type: "string",
          description: "Filter unheard clips by project basename.",
        },
        limit: {
          type: "number",
          description: "Maximum number of unheard clips to include.",
        },
        markHeard: {
          type: "boolean",
          description: "Mark included unheard clips as played (default true).",
        },
        voice: {
          type: "string",
          description: "Optional voice name override.",
        },
        autoplay: {
          type: "boolean",
          description: "Whether to play automatically after synthesis (default true).",
        },
        forceSpeak: {
          type: "boolean",
          description: "Play locally even if Rex Speaker is not streaming.",
        },
      },
    },
  },
  {
    name: "voice_ask",
    description:
      "Ask the user a spoken question (and send actionable ntfy choice buttons when away). Set wait=true to wait for the answer.",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "Concise spoken question for the user.",
        },
        choices: {
          type: "array",
          items: { type: "string" },
          description: "Optional short answer choices (up to 3 become ntfy action buttons).",
        },
        timeoutMs: {
          type: "number",
          description: "Prompt expiry / wait timeout in milliseconds.",
        },
        wait: {
          type: "boolean",
          description: "Wait until the user answers or the prompt times out.",
        },
        agent: {
          type: "string",
          description: "Agent identifier.",
        },
        voice: {
          type: "string",
          description: "Optional voice name override.",
        },
        forceSpeak: {
          type: "boolean",
          description: "Play locally even if Rex Speaker is not streaming.",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "voice_read",
    description: "Read long-form text, markdown, or a file aloud as a replayable clip.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Inline text or markdown content to read aloud.",
        },
        filePath: {
          type: "string",
          description: "Path to a local file to read aloud.",
        },
        title: {
          type: "string",
          description: "Optional title announced and saved with the clip.",
        },
        mode: {
          type: "string",
          enum: ["full", "summary"],
          description: "Read full cleaned text or a spoken summary (default 'full').",
        },
        voice: {
          type: "string",
          description: "Optional voice name override.",
        },
        segments: {
          type: "array",
          items: SEGMENT_SCHEMA,
          description: "Explicit pre-split segments to synthesize.",
        },
        autoplay: {
          type: "boolean",
          description: "Whether to play automatically after synthesis (default true).",
        },
        forceSpeak: {
          type: "boolean",
          description: "Play locally even if Rex Speaker is not streaming.",
        },
        priority: {
          type: "string",
          enum: ["ambient", "normal", "high", "urgent"],
          description: "Queue priority (default 'ambient').",
        },
      },
    },
  },
  {
    name: "voice_control",
    description:
      "Inspect rex-voice status, presence, clips, or prompts, or control playback (replay, stop, skip, mute, unmute, mode, catchup, respond).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "presence",
            "prompts",
            "respond",
            "replay",
            "stop",
            "skip",
            "mute",
            "unmute",
            "mode",
            "catchup",
            "list",
          ],
          description: "Control action to execute.",
        },
        mode: {
          type: "string",
          enum: ["off", "on", "auto"],
          description: "Target voice mode when action is 'mode'.",
        },
        clipId: {
          type: "string",
          description: "Optional clip ID when action is 'replay'.",
        },
        blockId: {
          type: "string",
          description: "Optional Rex pane/block ID for pane-scoped mode override.",
        },
        limit: {
          type: "number",
          description: "Max items to return when action is 'list' or 'prompts'.",
        },
        promptId: {
          type: "string",
          description: "Prompt ID when action is 'respond'.",
        },
        answer: {
          type: "string",
          description: "Answer text when action is 'respond'.",
        },
        status: {
          type: "string",
          enum: ["pending", "answered", "timed_out", "cancelled"],
          description: "Optional prompt status filter when action is 'prompts'.",
        },
      },
      required: ["action"],
    },
  },
];

const VALID_PRIORITIES = new Set<SpeakPriority>(["ambient", "normal", "high", "urgent"]);
const VALID_CONDENSE = new Set<CondenseMode>(["auto", "always", "never"]);
const VALID_STYLES = new Set<SpeakStyle>(["memo", "alert", "brief", "verbatim"]);
const VALID_PROMPT_STATUSES = new Set<PromptStatus>([
  "pending",
  "answered",
  "timed_out",
  "cancelled",
]);

function isValidMode(value: unknown): value is VoiceMode {
  return value === "off" || value === "on" || value === "auto";
}

function isValidPriority(value: unknown): value is SpeakPriority {
  return typeof value === "string" && VALID_PRIORITIES.has(value as SpeakPriority);
}

function isValidCondense(value: unknown): value is CondenseMode {
  return typeof value === "string" && VALID_CONDENSE.has(value as CondenseMode);
}

function isValidStyle(value: unknown): value is SpeakStyle {
  return typeof value === "string" && VALID_STYLES.has(value as SpeakStyle);
}

function isValidPromptStatus(value: unknown): value is PromptStatus {
  return typeof value === "string" && VALID_PROMPT_STATUSES.has(value as PromptStatus);
}

function parseSpeechSegments(raw: unknown): SpeechSegment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SpeechSegment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const seg = entry as Record<string, unknown>;
    if (typeof seg.text !== "string" || seg.text.trim().length === 0) continue;
    const item: SpeechSegment = { text: seg.text };
    if (typeof seg.voice === "string" && seg.voice.trim()) {
      item.voice = seg.voice.trim();
    }
    if (typeof seg.pauseMs === "number" && Number.isFinite(seg.pauseMs)) {
      item.pauseMs = seg.pauseMs;
    }
    if (isValidCueName(seg.cue)) {
      item.cue = seg.cue;
    }
    out.push(item);
  }
  return out.length > 0 ? out : undefined;
}

export class VoiceMcpServer {
  private readonly daemon: McpDaemonClient;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;

  private buffer: Buffer = Buffer.alloc(0);
  private started = false;
  private closed = false;
  private pending = Promise.resolve();

  private readonly onDataBound = (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    this.buffer = Buffer.concat([this.buffer, buf]);
    this.parseBuffer();
  };

  private readonly onEndBound = () => {
    this.closed = true;
  };

  constructor(options: McpServerOptions) {
    this.daemon = options.daemon;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.env = options.env ?? process.env;
    this.cwd = options.cwd ?? process.cwd();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.input.on("data", this.onDataBound);
    this.input.on("end", this.onEndBound);
  }

  stop(): void {
    if (!this.started) return;
    this.closed = true;
    this.input.off("data", this.onDataBound);
    this.input.off("end", this.onEndBound);
  }

  private parseBuffer(): void {
    while (this.buffer.length > 0) {
      // Skip leading blank CR/LF between messages.
      let leadingOffset = 0;
      while (
        leadingOffset < this.buffer.length &&
        (this.buffer[leadingOffset] === 0x0d || this.buffer[leadingOffset] === 0x0a)
      ) {
        leadingOffset += 1;
      }
      if (leadingOffset > 0) {
        this.buffer = this.buffer.subarray(leadingOffset);
        if (this.buffer.length === 0) return;
      }

      // Detect Content-Length framed message (case-insensitive header).
      const prefix = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString("latin1");
      if (/^content-length\s*:/i.test(prefix)) {
        const sepIdx = this.buffer.indexOf("\r\n\r\n");
        const lfSepIdx = sepIdx >= 0 ? -1 : this.buffer.indexOf("\n\n");
        const headerEnd = sepIdx >= 0 ? sepIdx : lfSepIdx;
        const sepLen = sepIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) return; // Incomplete headers

        const headerText = this.buffer.subarray(0, headerEnd).toString("latin1");
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (!match) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          this.sendError(null, -32700, "Invalid Content-Length header", "content-length");
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = headerEnd + sepLen;
        if (this.buffer.length < bodyStart + contentLength) return; // Incomplete body

        const bodyText = this.buffer
          .subarray(bodyStart, bodyStart + contentLength)
          .toString("utf8");
        this.buffer = this.buffer.subarray(bodyStart + contentLength);
        this.enqueueMessage(bodyText, "content-length");
        continue;
      }

      // Otherwise treat as newline-delimited JSON.
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx < 0) return; // Incomplete line

      const line = this.buffer.subarray(0, nlIdx).toString("utf8").replace(/\r$/, "").trim();
      this.buffer = this.buffer.subarray(nlIdx + 1);
      if (!line) continue;
      this.enqueueMessage(line, "newline");
    }
  }

  private enqueueMessage(rawJson: string, framing: FramingMode): void {
    this.pending = this.pending.then(async () => {
      await this.handleRawMessage(rawJson, framing);
    });
  }

  private writePayload(payload: Record<string, unknown>, framing: FramingMode): void {
    if (this.closed) return;
    const json = JSON.stringify(payload);
    if (framing === "content-length") {
      const byteLength = Buffer.byteLength(json, "utf8");
      this.output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`, "utf8");
    } else {
      this.output.write(`${json}\n`, "utf8");
    }
  }

  private sendResult(id: string | number | null, result: unknown, framing: FramingMode): void {
    this.writePayload({ jsonrpc: "2.0", id, result }, framing);
  }

  private sendError(
    id: string | number | null,
    code: number,
    message: string,
    framing: FramingMode,
  ): void {
    this.writePayload({ jsonrpc: "2.0", id, error: { code, message } }, framing);
  }

  private async handleRawMessage(rawJson: string, framing: FramingMode): Promise<void> {
    let msg: JsonRpcRequest;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.sendError(null, -32600, "Invalid Request", framing);
        return;
      }
      msg = parsed as JsonRpcRequest;
    } catch {
      this.sendError(null, -32700, "Parse error", framing);
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = hasId ? (msg.id as string | number | null) : null;
    const method = msg.method;

    if (typeof method !== "string") {
      if (hasId) {
        this.sendError(id, -32600, "Missing method", framing);
      }
      return;
    }

    // Notifications (no id) never elicit a JSON-RPC response.
    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return;
    }

    if (!hasId) {
      return;
    }

    try {
      if (method === "initialize") {
        const requestedVersion =
          typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        this.sendResult(
          id,
          {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: SERVER_INFO,
          },
          framing,
        );
        return;
      }

      if (method === "ping") {
        this.sendResult(id, {}, framing);
        return;
      }

      if (method === "tools/list") {
        this.sendResult(id, { tools: TOOLS }, framing);
        return;
      }

      if (method === "tools/call") {
        const result = await this.handleToolCall(msg.params ?? {});
        this.sendResult(id, result, framing);
        return;
      }

      this.sendError(id, -32601, `Method not found: ${method}`, framing);
    } catch (err) {
      this.sendError(
        id,
        -32603,
        err instanceof Error ? err.message : "Internal error",
        framing,
      );
    }
  }

  private async ensureDaemonReady(): Promise<void> {
    if (this.daemon.ensureDaemon) {
      const ok = await this.daemon.ensureDaemon();
      if (!ok) {
        throw new Error("rex-voice daemon is unavailable and could not be started");
      }
    }
  }

  private async handleToolCall(
    params: Record<string, unknown>,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
    const toolName = params.name;
    const args =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      await this.ensureDaemonReady();

      if (toolName === "voice_reply") {
        const segments = parseSpeechSegments(args.segments);
        const text = typeof args.text === "string" ? args.text : "";
        if (text.trim().length === 0 && !segments) {
          return {
            content: [{ type: "text", text: "Missing required argument: text (or segments)" }],
            isError: true,
          };
        }

        if (args.cue !== undefined && !isValidCueName(args.cue)) {
          return {
            content: [
              { type: "text", text: `Invalid cue (expected one of: ${CUE_NAMES.join(", ")})` },
            ],
            isError: true,
          };
        }

        const response = await this.daemon.speak({
          text,
          agent: typeof args.agent === "string" ? args.agent : "agent",
          voice: typeof args.voice === "string" ? args.voice : undefined,
          priority: isValidPriority(args.priority) ? args.priority : "normal",
          condense: isValidCondense(args.condense) ? args.condense : undefined,
          style: isValidStyle(args.style) ? args.style : undefined,
          cue: isValidCueName(args.cue) ? args.cue : undefined,
          replaceKey:
            typeof args.replaceKey === "string" && args.replaceKey.trim()
              ? args.replaceKey.trim()
              : undefined,
          ttlMs:
            typeof args.ttlMs === "number" && Number.isFinite(args.ttlMs) && args.ttlMs > 0
              ? args.ttlMs
              : undefined,
          segments,
          autoplay: typeof args.autoplay === "boolean" ? args.autoplay : true,
          forceSpeak: typeof args.forceSpeak === "boolean" ? args.forceSpeak : undefined,
          turnKey: typeof args.turnKey === "string" ? args.turnKey : undefined,
          source: "mcp",
          sessionId: this.env.REX_SESSION?.trim() || undefined,
          blockId: this.env.REX_BLOCK?.trim() || undefined,
          cwd: this.cwd,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      }

      if (toolName === "voice_cue") {
        if (!isValidCueName(args.cue)) {
          return {
            content: [
              { type: "text", text: `Invalid or missing cue (expected one of: ${CUE_NAMES.join(", ")})` },
            ],
            isError: true,
          };
        }
        if (!this.daemon.playCue) {
          throw new Error("Daemon client does not support playCue");
        }
        const response = await this.daemon.playCue({
          cue: args.cue,
          blockId: this.env.REX_BLOCK?.trim() || undefined,
          cwd: this.cwd,
          forcePlay: typeof args.forcePlay === "boolean" ? args.forcePlay : undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      }

      if (toolName === "voice_briefing") {
        if (!this.daemon.briefing) {
          throw new Error("Daemon client does not support briefing");
        }
        const response = await this.daemon.briefing({
          agent: typeof args.agent === "string" ? args.agent : undefined,
          project: typeof args.project === "string" ? args.project : undefined,
          limit:
            typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
              ? Math.floor(args.limit)
              : undefined,
          markHeard: typeof args.markHeard === "boolean" ? args.markHeard : undefined,
          voice: typeof args.voice === "string" ? args.voice : undefined,
          autoplay: typeof args.autoplay === "boolean" ? args.autoplay : undefined,
          forceSpeak: typeof args.forceSpeak === "boolean" ? args.forceSpeak : undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      }

      if (toolName === "voice_ask") {
        if (typeof args.question !== "string" || args.question.trim().length === 0) {
          return {
            content: [{ type: "text", text: "Missing required argument: question" }],
            isError: true,
          };
        }
        if (!this.daemon.ask) {
          throw new Error("Daemon client does not support ask");
        }
        const choices = Array.isArray(args.choices)
          ? args.choices
              .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
              .map((c) => c.trim())
          : undefined;
        const response = await this.daemon.ask({
          question: args.question,
          choices: choices && choices.length > 0 ? choices : undefined,
          timeoutMs:
            typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
              ? args.timeoutMs
              : undefined,
          wait: typeof args.wait === "boolean" ? args.wait : undefined,
          agent: typeof args.agent === "string" ? args.agent : "agent",
          voice: typeof args.voice === "string" ? args.voice : undefined,
          forceSpeak: typeof args.forceSpeak === "boolean" ? args.forceSpeak : undefined,
          sessionId: this.env.REX_SESSION?.trim() || undefined,
          blockId: this.env.REX_BLOCK?.trim() || undefined,
          cwd: this.cwd,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      }

      if (toolName === "voice_read") {
        const segments = parseSpeechSegments(args.segments);
        const text = typeof args.text === "string" ? args.text : undefined;
        const filePath = typeof args.filePath === "string" ? args.filePath : undefined;
        if ((!text || !text.trim()) && (!filePath || !filePath.trim()) && !segments) {
          return {
            content: [
              { type: "text", text: "Missing required argument: text, filePath, or segments" },
            ],
            isError: true,
          };
        }
        if (!this.daemon.read) {
          throw new Error("Daemon client does not support read");
        }
        const response = await this.daemon.read({
          text,
          filePath,
          title: typeof args.title === "string" ? args.title : undefined,
          mode: args.mode === "summary" || args.mode === "full" ? args.mode : undefined,
          voice: typeof args.voice === "string" ? args.voice : undefined,
          segments,
          autoplay: typeof args.autoplay === "boolean" ? args.autoplay : undefined,
          forceSpeak: typeof args.forceSpeak === "boolean" ? args.forceSpeak : undefined,
          priority: isValidPriority(args.priority) ? args.priority : undefined,
          sessionId: this.env.REX_SESSION?.trim() || undefined,
          blockId: this.env.REX_BLOCK?.trim() || undefined,
          cwd: this.cwd,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
        };
      }

      if (toolName === "voice_control") {
        const action = args.action;
        if (typeof action !== "string") {
          return {
            content: [{ type: "text", text: "Missing required argument: action" }],
            isError: true,
          };
        }

        let payload: unknown;
        switch (action) {
          case "status":
            payload = await this.daemon.health();
            break;
          case "presence":
            if (!this.daemon.presence) {
              throw new Error("Daemon client does not support presence");
            }
            payload = await this.daemon.presence();
            break;
          case "prompts": {
            if (!this.daemon.listPrompts) {
              throw new Error("Daemon client does not support listPrompts");
            }
            const limit =
              typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
            const status = isValidPromptStatus(args.status) ? args.status : undefined;
            const prompts = await this.daemon.listPrompts({ status, limit });
            payload = { prompts };
            break;
          }
          case "respond": {
            if (!this.daemon.respondPrompt) {
              throw new Error("Daemon client does not support respondPrompt");
            }
            const promptId = typeof args.promptId === "string" ? args.promptId.trim() : "";
            const answer = typeof args.answer === "string" ? args.answer.trim() : "";
            if (!promptId || !answer) {
              return {
                content: [
                  { type: "text", text: "Missing required arguments: promptId and answer" },
                ],
                isError: true,
              };
            }
            payload = await this.daemon.respondPrompt(promptId, answer, "mcp");
            break;
          }
          case "replay":
            payload = await this.daemon.replay(
              typeof args.clipId === "string" ? args.clipId : undefined,
            );
            break;
          case "stop":
            payload = await this.daemon.stop();
            break;
          case "skip":
            payload = await this.daemon.skip();
            break;
          case "mute":
            payload = await this.daemon.mute();
            break;
          case "unmute":
            payload = await this.daemon.unmute();
            break;
          case "catchup":
            payload = await this.daemon.catchup();
            break;
          case "list": {
            const limit =
              typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 20;
            const clips = await this.daemon.listClips({ limit });
            payload = { clips };
            break;
          }
          case "mode": {
            if (!isValidMode(args.mode)) {
              return {
                content: [{ type: "text", text: "Invalid or missing mode (expected off|on|auto)" }],
                isError: true,
              };
            }
            const blockId =
              typeof args.blockId === "string"
                ? args.blockId
                : this.env.REX_BLOCK?.trim() || undefined;
            payload = await this.daemon.setMode(args.mode, blockId);
            break;
          }
          default:
            return {
              content: [{ type: "text", text: `Unknown action: ${action}` }],
              isError: true,
            };
        }

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      }

      return {
        content: [{ type: "text", text: `Unknown tool: ${String(toolName)}` }],
        isError: true,
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        isError: true,
      };
    }
  }
}
