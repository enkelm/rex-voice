import type { Readable, Writable } from "node:stream";
import type {
  ClipRecord,
  ClipStatus,
  DaemonHealth,
  SpeakRequest,
  SpeakResponse,
  VoiceMode,
} from "../types.js";

export interface McpDaemonClient {
  ensureDaemon?(): Promise<boolean>;
  health(): Promise<DaemonHealth | null>;
  speak(req: SpeakRequest): Promise<SpeakResponse>;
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
  version: "0.1.0",
};

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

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
          description: "Natural, concise spoken text to read aloud.",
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
          enum: ["normal", "high"],
          description: "Queue priority; 'high' inserts at the front of the playback queue.",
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
      required: ["text"],
    },
  },
  {
    name: "voice_control",
    description:
      "Inspect rex-voice status or recent clips, or control playback (replay, stop, skip, mute, unmute, mode, catchup).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "replay", "stop", "skip", "mute", "unmute", "mode", "catchup", "list"],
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
          description: "Max clips to return when action is 'list'.",
        },
      },
      required: ["action"],
    },
  },
];

function isValidMode(value: unknown): value is VoiceMode {
  return value === "off" || value === "on" || value === "auto";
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
        if (typeof args.text !== "string" || args.text.trim().length === 0) {
          return {
            content: [{ type: "text", text: "Missing required argument: text" }],
            isError: true,
          };
        }

        const response = await this.daemon.speak({
          text: args.text,
          agent: typeof args.agent === "string" ? args.agent : "agent",
          voice: typeof args.voice === "string" ? args.voice : undefined,
          priority: args.priority === "high" ? "high" : "normal",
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
