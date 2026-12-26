import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ClipStatus, SpeakRequest, VoiceMode } from "../types.js";
import type { VoiceDaemonEngine } from "./engine.js";

export interface VoiceHttpServerOptions {
  host?: string;
  port?: number;
  onShutdown?: () => void;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const VALID_MODES = new Set<VoiceMode>(["off", "on", "auto"]);
const VALID_STATUSES = new Set<ClipStatus>(["queued", "playing", "played", "unheard", "failed"]);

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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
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

function renderMobileInboxHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0d1117" />
  <title>rex-voice · Voice Inbox</title>
  <style>
    :root {
      --bg: #0d1117;
      --panel: #161b22;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #58a6ff;
      --green: #3fb950;
      --amber: #d29922;
      --red: #f85149;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      padding: env(safe-area-inset-top, 12px) 14px calc(env(safe-area-inset-bottom, 16px) + 16px);
      max-width: 720px;
      margin-inline: auto;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 0;
      border-bottom: 1px solid var(--border);
    }
    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.01em;
    }
    .status-line {
      font-size: 12px;
      color: var(--muted);
      margin-top: 3px;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 12px 0 16px;
    }
    button {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
    }
    button:active { opacity: 0.75; }
    button.primary {
      border-color: var(--accent);
      color: var(--accent);
    }
    button.active {
      background: rgba(88, 166, 255, 0.16);
      border-color: var(--accent);
      color: var(--accent);
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
    }
    .card.unheard { border-color: var(--amber); }
    .card.playing { border-color: var(--green); }
    .meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .badge {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      color: var(--text);
    }
    .badge.unheard { color: var(--amber); border-color: var(--amber); }
    .badge.playing { color: var(--green); border-color: var(--green); }
    .badge.failed { color: var(--red); border-color: var(--red); }
    .text {
      font-size: 14px;
      line-height: 1.45;
      margin: 0 0 10px;
      white-space: pre-wrap;
    }
    .actions {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .empty {
      text-align: center;
      color: var(--muted);
      padding: 36px 12px;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>rex-voice</h1>
      <div class="status-line" id="statusLine">Loading…</div>
    </div>
    <button id="refreshBtn">Refresh</button>
  </header>

  <div class="controls">
    <button id="modeBtn">Mode: …</button>
    <button id="muteBtn">Mute</button>
    <button id="catchupBtn">Catchup</button>
    <button id="stopBtn">Stop</button>
  </div>

  <main class="list" id="clipList">
    <div class="empty">Loading clips…</div>
  </main>

  <audio id="player" preload="none"></audio>

  <script>
    const player = document.getElementById("player");
    const statusLine = document.getElementById("statusLine");
    const clipList = document.getElementById("clipList");
    const modeBtn = document.getElementById("modeBtn");
    const muteBtn = document.getElementById("muteBtn");
    const catchupBtn = document.getElementById("catchupBtn");
    const stopBtn = document.getElementById("stopBtn");
    const refreshBtn = document.getElementById("refreshBtn");

    let currentHealth = null;
    let activeClipId = null;

    function configureTransientAudioSession() {
      try {
        if ("audioSession" in navigator && navigator.audioSession) {
          navigator.audioSession.type = "transient";
        }
      } catch (_) {}
    }

    function relativeTime(iso) {
      const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
      if (diff < 60) return diff + "s ago";
      if (diff < 3600) return Math.floor(diff / 60) + "m ago";
      if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
      return Math.floor(diff / 86400) + "d ago";
    }

    async function playClipLocally(clipId) {
      configureTransientAudioSession();
      if (activeClipId === clipId && !player.paused) {
        player.pause();
        activeClipId = null;
        renderClips(lastClips);
        return;
      }
      activeClipId = clipId;
      player.src = "/clips/" + encodeURIComponent(clipId) + "/audio";
      try {
        await player.play();
      } catch (_) {
        activeClipId = null;
      }
      renderClips(lastClips);
    }

    player.addEventListener("ended", () => {
      activeClipId = null;
      renderClips(lastClips);
    });
    player.addEventListener("pause", () => {
      if (player.ended) return;
      activeClipId = null;
      renderClips(lastClips);
    });

    let lastClips = [];

    function renderClips(clips) {
      lastClips = clips;
      if (!clips.length) {
        clipList.innerHTML = '<div class="empty">No voice clips yet.</div>';
        return;
      }
      clipList.innerHTML = "";
      for (const clip of clips) {
        const card = document.createElement("article");
        card.className = "card " + (clip.status || "");

        const meta = document.createElement("div");
        meta.className = "meta";
        const left = document.createElement("span");
        const badge = document.createElement("span");
        badge.className = "badge " + (clip.status || "");
        badge.textContent = clip.agent + " · " + clip.status;
        left.appendChild(badge);
        const right = document.createElement("span");
        const dur = clip.durationMs ? " · " + (clip.durationMs / 1000).toFixed(1) + "s" : "";
        right.textContent = relativeTime(clip.createdAt) + dur;
        meta.append(left, right);

        const body = document.createElement("p");
        body.className = "text";
        body.textContent = clip.text;

        const actions = document.createElement("div");
        actions.className = "actions";

        const playBtn = document.createElement("button");
        const isPlayingHere = activeClipId === clip.id && !player.paused;
        playBtn.className = isPlayingHere ? "active" : "primary";
        playBtn.textContent = isPlayingHere ? "Pause" : "Play here";
        playBtn.onclick = () => playClipLocally(clip.id);

        const hostBtn = document.createElement("button");
        hostBtn.textContent = "Replay on host";
        hostBtn.onclick = async () => {
          await fetch("/playback/replay", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ clipId: clip.id }),
          });
          await refresh();
        };

        actions.append(playBtn, hostBtn);
        card.append(meta, body, actions);
        clipList.appendChild(card);
      }
    }

    async function refresh() {
      try {
        const [hRes, cRes] = await Promise.all([fetch("/health"), fetch("/clips?limit=50")]);
        currentHealth = await hRes.json();
        const data = await cRes.json();

        const rex = currentHealth.rexSpeaker && currentHealth.rexSpeaker.streaming ? "Rex Speaker live" : "Local / away";
        statusLine.textContent =
          "Mode: " + currentHealth.mode +
          (currentHealth.muted ? " (muted)" : "") +
          " · " + rex +
          " · Unheard: " + currentHealth.unheardCount;

        modeBtn.textContent = "Mode: " + currentHealth.mode;
        muteBtn.textContent = currentHealth.muted ? "Unmute" : "Mute";
        muteBtn.className = currentHealth.muted ? "active" : "";

        renderClips(data.clips || []);
      } catch (err) {
        statusLine.textContent = "Daemon offline";
      }
    }

    modeBtn.onclick = async () => {
      const order = ["auto", "on", "off"];
      const next = order[(order.indexOf(currentHealth?.mode || "auto") + 1) % order.length];
      await fetch("/playback/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
      await refresh();
    };

    muteBtn.onclick = async () => {
      const endpoint = currentHealth?.muted ? "/playback/unmute" : "/playback/mute";
      await fetch(endpoint, { method: "POST" });
      await refresh();
    };

    catchupBtn.onclick = async () => {
      await fetch("/playback/catchup", { method: "POST" });
      await refresh();
    };

    stopBtn.onclick = async () => {
      player.pause();
      activeClipId = null;
      await fetch("/playback/stop", { method: "POST" });
      await refresh();
    };

    refreshBtn.onclick = () => refresh();
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refresh();
    });

    refresh();
  </script>
</body>
</html>`;
}

export class VoiceHttpServer {
  private readonly engine: VoiceDaemonEngine;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly onShutdown?: () => void;
  private readonly server: Server;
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
        const html = renderMobileInboxHtml();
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

      if (method === "POST" && pathname === "/speak") {
        let body: Record<string, unknown>;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid JSON" });
          return;
        }
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          sendJson(res, 400, { error: "Missing required string field: text" });
          return;
        }

        const speakReq: SpeakRequest = {
          text: body.text,
          rawText: typeof body.rawText === "string" ? body.rawText : undefined,
          agent: typeof body.agent === "string" ? body.agent : undefined,
          voice: typeof body.voice === "string" ? body.voice : undefined,
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          blockId: typeof body.blockId === "string" ? body.blockId : undefined,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          turnKey: typeof body.turnKey === "string" ? body.turnKey : undefined,
          priority: body.priority === "high" ? "high" : "normal",
          autoplay: typeof body.autoplay === "boolean" ? body.autoplay : undefined,
          source:
            body.source === "mcp" ||
            body.source === "hook" ||
            body.source === "cli" ||
            body.source === "http"
              ? body.source
              : "http",
          forceSpeak: typeof body.forceSpeak === "boolean" ? body.forceSpeak : undefined,
        };

        const result = await this.engine.speak(speakReq);
        const audioUrl = result.clip.id ? `${this.baseUrl}/clips/${result.clip.id}/audio` : "";
        sendJson(res, 200, { ...result, audioUrl });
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
        const agent = url.searchParams.get("agent") || undefined;
        const sessionId = url.searchParams.get("sessionId") || undefined;

        const clips = this.engine.store.list({ limit, status, agent, sessionId });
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
        const mode = body.mode;
        if (typeof mode !== "string" || !VALID_MODES.has(mode as VoiceMode)) {
          sendJson(res, 400, { error: "Invalid mode; expected 'off', 'on', or 'auto'" });
          return;
        }
        const blockId = typeof body.blockId === "string" ? body.blockId : undefined;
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
