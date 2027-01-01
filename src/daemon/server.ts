import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename } from "node:path";
import { CUE_NAMES, isValidCueName } from "../audio/cues.js";
import { listAudioDevices } from "../audio/player.js";
import type {
  AskRequest,
  BriefingRequest,
  ClipKind,
  ClipStatus,
  CondenseMode,
  ConfigUpdatePatch,
  DiscoveredModelInfo,
  PromptStatus,
  ReadRequest,
  SpeakPriority,
  SpeakRequest,
  SpeakStyle,
  SpeechSegment,
  VoiceMode,
} from "../types.js";
import type { VoiceDaemonEngine } from "./engine.js";
import { renderPodcastFeedXml } from "./feed.js";
import { POCKET_TTS_VOICES, renderVoiceWebUiHtml } from "./web-ui.js";

export interface VoiceHttpServerOptions {
  host?: string;
  port?: number;
  onShutdown?: () => void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BODY_BYTES = 15 * 1024 * 1024;
const MAX_AUDIO_JSON_BYTES = 20 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 25_000;

const VALID_MODES = new Set<VoiceMode>(["off", "on", "auto"]);
const VALID_STATUSES = new Set<ClipStatus>(["queued", "playing", "played", "unheard", "failed"]);
const VALID_PRIORITIES = new Set<SpeakPriority>(["ambient", "normal", "high", "urgent"]);
const VALID_CONDENSE_MODES = new Set<CondenseMode>(["auto", "always", "never"]);
const VALID_STYLES = new Set<SpeakStyle>(["memo", "alert", "brief", "verbatim"]);
const VALID_KINDS = new Set<ClipKind>(["speech", "briefing", "read", "prompt"]);
const VALID_PROMPT_STATUSES = new Set<PromptStatus>([
  "pending",
  "answered",
  "timed_out",
  "cancelled",
]);

interface SseClientEntry {
  res: ServerResponse;
  cleanup: () => void;
}

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Range");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  setCorsHeaders(res);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks, total);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, maxBytes);
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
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
  return out;
}

function parseByteRange(
  rangeHeader: string,
  size: number,
): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return "invalid";

  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";
  if (startStr === "" && endStr === "") return "invalid";

  let start: number;
  let end: number;

  if (startStr === "") {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    end = endStr === "" ? size - 1 : Number(endStr);
  }

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    return "invalid";
  }

  end = Math.min(end, size - 1);
  return { start, end };
}

function resolveModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/models$/i.test(trimmed)) return trimmed;
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/i, "/models");
  }
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/models`;
  return `${trimmed}/v1/models`;
}

export async function discoverOpenAiModels(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 2500,
): Promise<{ ok: boolean; url: string; models: DiscoveredModelInfo[]; error?: string }> {
  const url = resolveModelsUrl(baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();

  try {
    const headers: Record<string, string> = {};
    if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
    const res = await fetch(url, { method: "GET", headers, signal: controller.signal });
    if (!res.ok) {
      return { ok: false, url, models: [], error: `HTTP ${res.status}` };
    }
    const payload = (await res.json()) as { data?: unknown };
    const list = Array.isArray(payload?.data) ? payload.data : [];
    const models: DiscoveredModelInfo[] = [];

    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (!id) continue;
      const meta = (item.meta as Record<string, unknown> | undefined)?.llamaswap as
        | Record<string, unknown>
        | undefined;
      const aliases = Array.isArray(meta?.aliases)
        ? meta.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : undefined;
      const statusObj = item.status as Record<string, unknown> | undefined;
      models.push({
        id,
        ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
        ...(typeof item.owned_by === "string" ? { ownedBy: item.owned_by } : {}),
        ...(typeof meta?.peerID === "string" ? { peer: meta.peerID } : {}),
        ...(typeof statusObj?.value === "string" ? { status: statusObj.value } : {}),
      });
    }

    return { ok: true, url, models };
  } catch (err) {
    return {
      ok: false,
      url,
      models: [],
      error: err instanceof Error ? err.message : "Failed to fetch models",
    };
  } finally {
    clearTimeout(timer);
  }
}

export class VoiceHttpServer {
  private readonly engine: VoiceDaemonEngine;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly onShutdown?: () => void;
  private readonly server: Server;
  private readonly sseClients = new Set<SseClientEntry>();
  private boundPort: number;

  constructor(engine: VoiceDaemonEngine, options: VoiceHttpServerOptions = {}) {
    this.engine = engine;
    this.host = options.host ?? engine.config.host;
    this.requestedPort = options.port ?? engine.config.port;
    this.boundPort = this.requestedPort;
    this.onShutdown = options.onShutdown;
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  get port(): number {
    return this.boundPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address() as AddressInfo | null;
        if (addr && typeof addr === "object") {
          this.boundPort = addr.port;
        }
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.requestedPort, this.host);
    });
  }

  async stop(): Promise<void> {
    for (const client of Array.from(this.sseClients)) {
      client.cleanup();
      if (!client.res.writableEnded) {
        client.res.end();
      }
    }
    this.sseClients.clear();

    if (!this.server.listening) return;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      setCorsHeaders(res);

      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://${req.headers.host || `${this.host}:${this.boundPort}`}`);
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/") {
        const html = renderVoiceWebUiHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/health") {
        const health = await this.engine.health();
        sendJson(res, 200, { ...health, port: this.boundPort });
        return;
      }

      if (method === "GET" && pathname === "/presence") {
        const snapshot = await this.engine.presence();
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      if (method === "GET" && pathname === "/events") {
        await this.handleSseEvents(req, res);
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/feed.xml") {
        const kindParam = url.searchParams.get("kind");
        const kind =
          kindParam && VALID_KINDS.has(kindParam as ClipKind)
            ? (kindParam as ClipKind)
            : undefined;
        const agent = url.searchParams.get("agent") || undefined;
        const limitParam = url.searchParams.get("limit");
        const limit =
          limitParam !== null && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;

        let clips = this.engine.store.list({ agent });
        if (kind) {
          clips = clips.filter((c) => (c.kind ?? "speech") === kind);
        }
        if (limit !== undefined && limit >= 0) {
          clips = clips.slice(0, limit);
        }

        const feedBaseUrl =
          this.engine.config.ntfy.clipBaseUrl?.trim().replace(/\/+$/, "") ||
          (req.headers.host ? `http://${req.headers.host}` : this.baseUrl);
        const xml = renderPodcastFeedXml(clips, { baseUrl: feedBaseUrl });

        setCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "application/rss+xml; charset=utf-8",
          "Content-Length": Buffer.byteLength(xml),
        });
        res.end(method === "HEAD" ? undefined : xml);
        return;
      }

      if (method === "GET" && pathname === "/config") {
        sendJson(res, 200, {
          ok: true,
          config: this.engine.config,
          configPath: this.engine.configPath,
          pocketVoices: POCKET_TTS_VOICES,
        });
        return;
      }

      if (method === "POST" && pathname === "/config") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }
        const updated = this.engine.updateConfig(body as ConfigUpdatePatch);
        const health = await this.engine.health();
        sendJson(res, 200, { ok: true, config: updated, health: { ...health, port: this.boundPort } });
        return;
      }

      if (method === "GET" && pathname === "/devices") {
        const devices = await listAudioDevices(this.engine.config.audio.nativePlayerBin);
        sendJson(res, 200, { ok: true, devices });
        return;
      }

      if (method === "GET" && pathname === "/models") {
        const requestedUrl =
          url.searchParams.get("url")?.trim() ||
          this.engine.config.summarize.url?.trim() ||
          "http://127.0.0.1:8000/v1";
        const result = await discoverOpenAiModels(
          requestedUrl,
          this.engine.config.summarize.apiKey,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/speak") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }

        const segments = parseSpeechSegments(body.segments);
        const text = typeof body.text === "string" ? body.text : "";
        if (text.trim().length === 0 && (!segments || segments.length === 0)) {
          sendJson(res, 400, { error: "Missing required string field: text (or non-empty segments)" });
          return;
        }

        if (body.cue !== undefined && !isValidCueName(body.cue)) {
          sendJson(res, 400, {
            error: `Invalid cue; expected one of: ${CUE_NAMES.join(", ")}`,
          });
          return;
        }

        const priority: SpeakPriority =
          typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority as SpeakPriority)
            ? (body.priority as SpeakPriority)
            : "normal";

        const speakReq: SpeakRequest = {
          text,
          rawText: typeof body.rawText === "string" ? body.rawText : undefined,
          agent: typeof body.agent === "string" ? body.agent : undefined,
          voice: typeof body.voice === "string" ? body.voice : undefined,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          blockId: typeof body.blockId === "string" ? body.blockId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          turnKey: typeof body.turnKey === "string" ? body.turnKey : undefined,
          priority,
          autoplay: typeof body.autoplay === "boolean" ? body.autoplay : undefined,
          source:
            body.source === "mcp" ||
            body.source === "hook" ||
            body.source === "cli" ||
            body.source === "http"
              ? body.source
              : "http",
          forceSpeak: typeof body.forceSpeak === "boolean" ? body.forceSpeak : undefined,
          condense:
            typeof body.condense === "string" && VALID_CONDENSE_MODES.has(body.condense as CondenseMode)
              ? (body.condense as CondenseMode)
              : undefined,
          style:
            typeof body.style === "string" && VALID_STYLES.has(body.style as SpeakStyle)
              ? (body.style as SpeakStyle)
              : undefined,
          replaceKey: typeof body.replaceKey === "string" ? body.replaceKey : undefined,
          ttlMs:
            typeof body.ttlMs === "number" && Number.isFinite(body.ttlMs) && body.ttlMs > 0
              ? body.ttlMs
              : undefined,
          cue: isValidCueName(body.cue) ? body.cue : undefined,
          segments: segments && segments.length > 0 ? segments : undefined,
          kind:
            typeof body.kind === "string" && VALID_KINDS.has(body.kind as ClipKind)
              ? (body.kind as ClipKind)
              : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
        };

        const result = await this.engine.speak(speakReq);
        const audioUrl = result.clip.id ? `${this.baseUrl}/clips/${result.clip.id}/audio` : "";
        sendJson(res, 200, { ...result, audioUrl });
        return;
      }

      if (method === "POST" && pathname === "/cue") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }
        if (!isValidCueName(body.cue)) {
          sendJson(res, 400, {
            error: `Invalid cue; expected one of: ${CUE_NAMES.join(", ")}`,
          });
          return;
        }
        const result = await this.engine.playCue({
          cue: body.cue,
          blockId: typeof body.blockId === "string" ? body.blockId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          forcePlay: typeof body.forcePlay === "boolean" ? body.forcePlay : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/briefing") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }

        const briefingReq: BriefingRequest = {
          status:
            typeof body.status === "string" && VALID_STATUSES.has(body.status as ClipStatus)
              ? (body.status as ClipStatus)
              : undefined,
          agent: typeof body.agent === "string" ? body.agent : undefined,
          project: typeof body.project === "string" ? body.project : undefined,
          sinceIso: typeof body.sinceIso === "string" ? body.sinceIso : undefined,
          limit:
            typeof body.limit === "number" && Number.isFinite(body.limit) && body.limit > 0
              ? Math.floor(body.limit)
              : undefined,
          markHeard: typeof body.markHeard === "boolean" ? body.markHeard : undefined,
          voice: typeof body.voice === "string" ? body.voice : undefined,
          autoplay: typeof body.autoplay === "boolean" ? body.autoplay : undefined,
          forceSpeak: typeof body.forceSpeak === "boolean" ? body.forceSpeak : undefined,
        };

        const result = await this.engine.briefing(briefingReq);
        const audioUrl = result.clip?.id ? `${this.baseUrl}/clips/${result.clip.id}/audio` : result.audioUrl;
        sendJson(res, 200, {
          ...result,
          ...(audioUrl ? { audioUrl } : {}),
        });
        return;
      }

      if (method === "POST" && pathname === "/read") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }

        const segments = parseSpeechSegments(body.segments);
        const text = typeof body.text === "string" ? body.text : undefined;
        const filePath = typeof body.filePath === "string" ? body.filePath : undefined;

        if (
          (!text || !text.trim()) &&
          (!filePath || !filePath.trim()) &&
          (!segments || segments.length === 0)
        ) {
          sendJson(res, 400, {
            error: "Missing required field: text, filePath, or segments",
          });
          return;
        }

        const readReq: ReadRequest = {
          text,
          filePath,
          title: typeof body.title === "string" ? body.title : undefined,
          mode: body.mode === "summary" || body.mode === "full" ? body.mode : undefined,
          voice: typeof body.voice === "string" ? body.voice : undefined,
          agent: typeof body.agent === "string" ? body.agent : undefined,
          segments: segments && segments.length > 0 ? segments : undefined,
          autoplay: typeof body.autoplay === "boolean" ? body.autoplay : undefined,
          forceSpeak: typeof body.forceSpeak === "boolean" ? body.forceSpeak : undefined,
          priority:
            typeof body.priority === "string" && VALID_PRIORITIES.has(body.priority as SpeakPriority)
              ? (body.priority as SpeakPriority)
              : undefined,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          blockId: typeof body.blockId === "string" ? body.blockId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
        };

        const result = await this.engine.read(readReq);
        const audioUrl = result.clip.id ? `${this.baseUrl}/clips/${result.clip.id}/audio` : "";
        sendJson(res, 200, { ...result, audioUrl });
        return;
      }

      if (method === "POST" && pathname === "/ask") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }

        if (typeof body.question !== "string" || body.question.trim().length === 0) {
          sendJson(res, 400, { error: "Missing required string field: question" });
          return;
        }

        const choices = Array.isArray(body.choices)
          ? body.choices.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
          : undefined;

        const askReq: AskRequest = {
          question: body.question,
          choices: choices && choices.length > 0 ? choices : undefined,
          timeoutMs:
            typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
              ? body.timeoutMs
              : undefined,
          wait: typeof body.wait === "boolean" ? body.wait : undefined,
          agent: typeof body.agent === "string" ? body.agent : undefined,
          voice: typeof body.voice === "string" ? body.voice : undefined,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          blockId: typeof body.blockId === "string" ? body.blockId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          forceSpeak: typeof body.forceSpeak === "boolean" ? body.forceSpeak : undefined,
        };

        const result = await this.engine.ask(askReq);
        const audioUrl = result.clip?.id ? `${this.baseUrl}/clips/${result.clip.id}/audio` : result.audioUrl;
        sendJson(res, 200, {
          ...result,
          ...(audioUrl ? { audioUrl } : {}),
        });
        return;
      }

      if (method === "GET" && pathname === "/prompts") {
        const statusParam = url.searchParams.get("status");
        const status =
          statusParam && VALID_PROMPT_STATUSES.has(statusParam as PromptStatus)
            ? (statusParam as PromptStatus)
            : undefined;
        const limitParam = url.searchParams.get("limit");
        const limit =
          limitParam !== null && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;
        const prompts = this.engine.listPrompts({ status, limit });
        sendJson(res, 200, { ok: true, prompts });
        return;
      }

      const promptRespondMatch = /^\/prompts\/([^/]+)\/respond$/.exec(pathname);
      if (method === "POST" && promptRespondMatch) {
        const promptId = decodeURIComponent(promptRespondMatch[1]!);
        const contentType = (req.headers["content-type"] ?? "").toLowerCase();
        let answer = "";
        let answeredBy: string | undefined;

        try {
          if (contentType.startsWith("text/plain")) {
            const raw = await readRawBody(req);
            answer = raw.toString("utf8").trim();
          } else {
            const body = await readJsonBody(req);
            if (typeof body.answer === "string") {
              answer = body.answer.trim();
            }
            if (typeof body.answeredBy === "string" && body.answeredBy.trim()) {
              answeredBy = body.answeredBy.trim();
            }
          }
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid body" });
          return;
        }

        if (!answer) {
          sendJson(res, 400, { error: "Missing required string field: answer" });
          return;
        }

        const result = this.engine.respondPrompt(promptId, answer, answeredBy);
        if (!result.ok) {
          if (result.reason === "not-found") {
            sendJson(res, 404, { ok: false, error: "Prompt not found" });
          } else {
            sendJson(res, 409, {
              ok: false,
              error: "Prompt already resolved",
              prompt: result.prompt,
            });
          }
          return;
        }

        sendJson(res, 200, { ok: true, prompt: result.prompt });
        return;
      }

      const promptMatch = /^\/prompts\/([^/]+)$/.exec(pathname);
      if (method === "GET" && promptMatch) {
        const promptId = decodeURIComponent(promptMatch[1]!);
        const prompt = this.engine.getPrompt(promptId);
        if (!prompt) {
          sendJson(res, 404, { error: "Prompt not found" });
          return;
        }
        sendJson(res, 200, { ok: true, prompt });
        return;
      }

      if (method === "POST" && pathname === "/transcribe") {
        const contentType = (req.headers["content-type"] ?? "").toLowerCase();
        let audio: Buffer;
        let mimeType: string | undefined;
        let filename: string | undefined;
        let language: string | undefined;
        let prompt: string | undefined;
        let replyToClipId: string | undefined;
        let blockId: string | undefined;
        let sessionId: string | undefined;

        try {
          if (contentType.includes("application/json")) {
            const body = await readJsonBody(req, MAX_AUDIO_JSON_BYTES);
            if (typeof body.audioBase64 !== "string" || body.audioBase64.trim().length === 0) {
              sendJson(res, 400, { error: "Missing required string field: audioBase64" });
              return;
            }
            audio = Buffer.from(body.audioBase64, "base64");
            mimeType = typeof body.mimeType === "string" ? body.mimeType : undefined;
            filename = typeof body.filename === "string" ? body.filename : undefined;
            language = typeof body.language === "string" ? body.language : undefined;
            prompt = typeof body.prompt === "string" ? body.prompt : undefined;
            replyToClipId = typeof body.replyToClipId === "string" ? body.replyToClipId : undefined;
            blockId = typeof body.blockId === "string" ? body.blockId : undefined;
            sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
          } else {
            audio = await readRawBody(req, MAX_AUDIO_BODY_BYTES);
            mimeType = contentType.split(";")[0]?.trim() || "audio/wav";
            filename = url.searchParams.get("filename") || undefined;
            language = url.searchParams.get("language") || undefined;
            prompt = url.searchParams.get("prompt") || undefined;
            replyToClipId = url.searchParams.get("replyToClipId") || undefined;
            blockId = url.searchParams.get("blockId") || undefined;
            sessionId = url.searchParams.get("sessionId") || undefined;
          }
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid transcribe request" });
          return;
        }

        if (audio.length === 0) {
          sendJson(res, 400, { error: "Empty audio payload" });
          return;
        }
        if (audio.length > MAX_AUDIO_BODY_BYTES) {
          sendJson(res, 413, { error: "Audio payload exceeds 15 MB limit" });
          return;
        }

        try {
          const result = await this.engine.transcribe(audio, {
            mimeType,
            filename,
            language,
            prompt,
            replyToClipId,
            blockId,
            sessionId,
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const message = err instanceof Error ? err.message : "Transcription failed";
          const statusCode = /not available|no available stt/i.test(message) ? 503 : 500;
          sendJson(res, statusCode, { ok: false, error: message });
        }
        return;
      }

      if (method === "GET" && pathname === "/clips") {
        const limitParam = url.searchParams.get("limit");
        const limit =
          limitParam !== null && /^\d+$/.test(limitParam) ? Number(limitParam) : undefined;
        const statusParam = url.searchParams.get("status");
        const status =
          statusParam && VALID_STATUSES.has(statusParam as ClipStatus)
            ? (statusParam as ClipStatus)
            : undefined;
        const kindParam = url.searchParams.get("kind");
        const kind =
          kindParam && VALID_KINDS.has(kindParam as ClipKind)
            ? (kindParam as ClipKind)
            : undefined;
        const agent = url.searchParams.get("agent") || undefined;
        const sessionId = url.searchParams.get("sessionId") || undefined;
        const host = url.searchParams.get("host")?.trim().toLowerCase() || undefined;
        const project = url.searchParams.get("project")?.trim().toLowerCase() || undefined;
        const query = url.searchParams.get("q")?.trim().toLowerCase() || undefined;

        let clips = this.engine.store.list({ status, agent, sessionId });
        if (kind) {
          clips = clips.filter((c) => (c.kind ?? "speech") === kind);
        }
        if (host) {
          clips = clips.filter((c) => c.host.toLowerCase().replace(/\.local$/, "") === host.replace(/\.local$/, ""));
        }
        if (project) {
          clips = clips.filter((c) => {
            const name = c.cwd ? basename(c.cwd.replace(/[\\/]+$/, "")).toLowerCase() : "";
            return name === project;
          });
        }
        if (query) {
          clips = clips.filter((c) =>
            [c.text, c.rawText, c.agent, c.host, c.cwd, c.voice, c.sink, c.title]
              .filter(Boolean)
              .join(" ")
              .toLowerCase()
              .includes(query),
          );
        }
        if (limit !== undefined && limit >= 0) {
          clips = clips.slice(0, limit);
        }
        sendJson(res, 200, { clips });
        return;
      }

      const audioMatch = /^\/clips\/([^/]+)\/audio$/.exec(pathname);
      if ((method === "GET" || method === "HEAD") && audioMatch) {
        const clipId = decodeURIComponent(audioMatch[1]!);
        this.serveClipAudio(clipId, method === "HEAD", req, res);
        return;
      }

      const clipMatch = /^\/clips\/([^/]+)$/.exec(pathname);
      if (method === "GET" && clipMatch) {
        const clipId = decodeURIComponent(clipMatch[1]!);
        const clip = this.engine.store.get(clipId);
        if (!clip) {
          sendJson(res, 404, { error: "Clip not found" });
          return;
        }
        sendJson(res, 200, { clip });
        return;
      }

      if (method === "POST" && pathname === "/playback/replay") {
        let body: Record<string, unknown> = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }
        const clipId = typeof body.clipId === "string" ? body.clipId : undefined;
        const clip = this.engine.replay(clipId);
        if (!clip) {
          sendJson(res, 404, { ok: false, error: "No clip available to replay" });
          return;
        }
        sendJson(res, 200, { ok: true, clip });
        return;
      }

      if (method === "POST" && pathname === "/playback/stop") {
        const result = this.engine.stop();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/playback/skip") {
        const result = this.engine.skip();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/playback/mute") {
        const muted = this.engine.setMuted(true);
        sendJson(res, 200, { ok: true, muted });
        return;
      }

      if (method === "POST" && pathname === "/playback/unmute") {
        const muted = this.engine.setMuted(false);
        sendJson(res, 200, { ok: true, muted });
        return;
      }

      if (method === "POST" && pathname === "/playback/mode") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }
        const blockId = typeof body.blockId === "string" ? body.blockId : undefined;
        if (body.clearPane === true && blockId) {
          const result = this.engine.clearPaneMode(blockId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }
        const mode = body.mode;
        if (typeof mode !== "string" || !VALID_MODES.has(mode as VoiceMode)) {
          sendJson(res, 400, { error: "Invalid mode; expected 'off', 'on', or 'auto'" });
          return;
        }
        const result = this.engine.setMode(mode as VoiceMode, blockId);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/playback/catchup") {
        const result = await this.engine.catchup({ forceSpeak: true });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && pathname === "/shutdown") {
        sendJson(res, 200, { ok: true });
        setImmediate(() => {
          void this.stop().then(() => this.engine.shutdown()).finally(() => {
            this.onShutdown?.();
          });
        });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : "Internal server error" });
      } else {
        res.end();
      }
    }
  }

  private async handleSseEvents(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setCorsHeaders(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();

    const health = await this.engine.health();
    if (res.writableEnded || res.destroyed) return;

    const pendingPrompts = this.engine.listPrompts({ status: "pending" });
    const snapshot = {
      type: "snapshot",
      timestamp: new Date().toISOString(),
      data: {
        health: { ...health, port: this.boundPort },
        pendingPrompts,
      },
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const unsubscribe = this.engine.onEvent((event) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      } catch {
        // Ignore broken pipe; close handler cleans up.
      }
    });

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(": ping\n\n");
      } catch {
        // Ignore broken pipe.
      }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref();

    let cleaned = false;
    const entry: SseClientEntry = {
      res,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribe();
        this.sseClients.delete(entry);
      },
    };

    this.sseClients.add(entry);
    req.on("close", entry.cleanup);
    res.on("close", entry.cleanup);
  }

  private serveClipAudio(
    clipId: string,
    isHead: boolean,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const clip = this.engine.store.get(clipId);
    if (!clip || !clip.audioPath || !existsSync(clip.audioPath)) {
      sendJson(res, 404, { error: "Clip audio not found" });
      return;
    }

    const stat = statSync(clip.audioPath);
    const size = stat.size;
    const contentType = clip.mimeType || "audio/wav";
    const rangeHeader = req.headers.range;

    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, size);
      if (parsed === "invalid") {
        setCorsHeaders(res);
        res.writeHead(416, {
          "Content-Range": `bytes */${size}`,
          "Accept-Ranges": "bytes",
        });
        res.end();
        return;
      }

      const { start, end } = parsed;
      const chunkLength = end - start + 1;
      setCorsHeaders(res);
      res.writeHead(206, {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": chunkLength,
        "Cache-Control": "public, max-age=3600",
      });
      if (isHead) {
        res.end();
        return;
      }
      const stream = createReadStream(clip.audioPath, { start, end });
      stream.on("error", () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return;
    }

    setCorsHeaders(res);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Accept-Ranges": "bytes",
      "Content-Length": size,
      "Cache-Control": "public, max-age=3600",
    });
    if (isHead) {
      res.end();
      return;
    }
    const stream = createReadStream(clip.audioPath);
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  }
}
