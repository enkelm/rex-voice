import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AudioDeviceInfo } from "../audio/player.js";
import type {
  AskRequest,
  AskResponse,
  BriefingRequest,
  BriefingResponse,
  ClipKind,
  ClipRecord,
  ClipStatus,
  ConfigUpdatePatch,
  CueRequest,
  CueResponse,
  DaemonHealth,
  DiscoveredModelInfo,
  PresenceSnapshot,
  PromptRecord,
  PromptStatus,
  ReadRequest,
  ReadResponse,
  RexVoiceConfig,
  SpeakRequest,
  SpeakResponse,
  TranscribeOptions,
  TranscribeResult,
  VoiceMode,
} from "../types.js";

export interface EnsureDaemonOptions {
  entryScript?: string;
  timeoutMs?: number;
}

const DEFAULT_SPAWN_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function defaultCliEntryScript(): string {
  return fileURLToPath(new URL("../cli/index.js", import.meta.url));
}

export class VoiceDaemonClient {
  readonly baseUrl: string;
  readonly dataDir: string;

  constructor(config: Pick<RexVoiceConfig, "host" | "port" | "dataDir">) {
    this.baseUrl = `http://${config.host}:${config.port}`;
    this.dataDir = config.dataDir;
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs = 5000,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();

    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      });
      const text = await res.text();
      const parsed = text ? (JSON.parse(text) as T & { error?: string }) : ({} as T);
      if (!res.ok) {
        const msg =
          parsed && typeof parsed === "object" && "error" in parsed && typeof parsed.error === "string"
            ? parsed.error
            : `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(timeoutMs = 1500): Promise<DaemonHealth | null> {
    try {
      const data = await this.requestJson<DaemonHealth>("/health", { method: "GET" }, timeoutMs);
      return data && data.ok ? data : null;
    } catch {
      return null;
    }
  }

  async presence(timeoutMs = 2000): Promise<PresenceSnapshot & { ok: boolean }> {
    return this.requestJson<PresenceSnapshot & { ok: boolean }>(
      "/presence",
      { method: "GET" },
      timeoutMs,
    );
  }

  async isRunning(): Promise<boolean> {
    return (await this.health()) !== null;
  }

  async ensureDaemon(opts: EnsureDaemonOptions = {}): Promise<boolean> {
    if (await this.health(800)) return true;

    const timeoutMs = opts.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const lockPath = join(this.dataDir, "daemon-spawn.lock");
    mkdirSync(this.dataDir, { recursive: true });

    let acquiredLock = false;
    const tryAcquireLock = (): boolean => {
      try {
        const fd = openSync(lockPath, "wx");
        closeSync(fd);
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EEXIST") {
          try {
            const st = statSync(lockPath);
            if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
              unlinkSync(lockPath);
              const fd = openSync(lockPath, "wx");
              closeSync(fd);
              return true;
            }
          } catch {
            // Another process won the race.
          }
        }
        return false;
      }
    };

    try {
      acquiredLock = tryAcquireLock();
      if (acquiredLock) {
        // Double-check in case another daemon became ready right before lock acquisition.
        if (await this.health(500)) return true;

        const entryScript = opts.entryScript ?? defaultCliEntryScript();
        const child = spawn(process.execPath, [entryScript, "daemon", "run"], {
          detached: true,
          stdio: "ignore",
          env: process.env,
        });
        child.unref();
      }

      while (Date.now() < deadline) {
        if (await this.health(500)) return true;
        await sleep(100);
      }

      return (await this.health(500)) !== null;
    } finally {
      if (acquiredLock) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Ignore lock cleanup failure.
        }
      }
    }
  }

  async speak(req: SpeakRequest, timeoutMs = 30_000): Promise<SpeakResponse> {
    return this.requestJson<SpeakResponse>(
      "/speak",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      timeoutMs,
    );
  }

  async playCue(req: CueRequest, timeoutMs = 5000): Promise<CueResponse> {
    return this.requestJson<CueResponse>(
      "/cue",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      timeoutMs,
    );
  }

  async briefing(req: BriefingRequest = {}, timeoutMs = 45_000): Promise<BriefingResponse> {
    return this.requestJson<BriefingResponse>(
      "/briefing",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      timeoutMs,
    );
  }

  async read(req: ReadRequest, timeoutMs = 60_000): Promise<ReadResponse> {
    return this.requestJson<ReadResponse>(
      "/read",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      timeoutMs,
    );
  }

  async ask(req: AskRequest, timeoutMs?: number): Promise<AskResponse> {
    const effectiveTimeout =
      timeoutMs ??
      (req.wait ? Math.max(30_000, (req.timeoutMs ?? 120_000) + 10_000) : 30_000);
    return this.requestJson<AskResponse>(
      "/ask",
      {
        method: "POST",
        body: JSON.stringify(req),
      },
      effectiveTimeout,
    );
  }

  async listPrompts(filter: {
    status?: PromptStatus;
    limit?: number;
  } = {}): Promise<PromptRecord[]> {
    const params = new URLSearchParams();
    if (filter.status) params.set("status", filter.status);
    if (filter.limit !== undefined) params.set("limit", String(filter.limit));
    const qs = params.toString();
    const res = await this.requestJson<{ prompts: PromptRecord[] }>(
      `/prompts${qs ? `?${qs}` : ""}`,
      { method: "GET" },
    );
    return res.prompts ?? [];
  }

  async getPrompt(id: string): Promise<PromptRecord | null> {
    try {
      const res = await this.requestJson<{ prompt: PromptRecord }>(
        `/prompts/${encodeURIComponent(id)}`,
        { method: "GET" },
      );
      return res.prompt ?? null;
    } catch {
      return null;
    }
  }

  async respondPrompt(
    id: string,
    answer: string,
    answeredBy?: string,
  ): Promise<{ ok: boolean; prompt: PromptRecord }> {
    return this.requestJson<{ ok: boolean; prompt: PromptRecord }>(
      `/prompts/${encodeURIComponent(id)}/respond`,
      {
        method: "POST",
        body: JSON.stringify({
          answer,
          ...(answeredBy ? { answeredBy } : {}),
        }),
      },
    );
  }

  async transcribe(
    audioBase64: string,
    opts: Omit<TranscribeOptions, "signal"> & {
      replyToClipId?: string;
      blockId?: string;
      sessionId?: string;
    } = {},
    timeoutMs = 60_000,
  ): Promise<TranscribeResult & { ok: boolean; repliedToBlockId?: string }> {
    return this.requestJson<TranscribeResult & { ok: boolean; repliedToBlockId?: string }>(
      "/transcribe",
      {
        method: "POST",
        body: JSON.stringify({
          audioBase64,
          ...opts,
        }),
      },
      timeoutMs,
    );
  }

  async listClips(filter: {
    limit?: number;
    status?: ClipStatus;
    kind?: ClipKind;
    agent?: string;
    sessionId?: string;
  } = {}): Promise<ClipRecord[]> {
    const params = new URLSearchParams();
    if (filter.limit !== undefined) params.set("limit", String(filter.limit));
    if (filter.status) params.set("status", filter.status);
    if (filter.kind) params.set("kind", filter.kind);
    if (filter.agent) params.set("agent", filter.agent);
    if (filter.sessionId) params.set("sessionId", filter.sessionId);
    const qs = params.toString();
    const res = await this.requestJson<{ clips: ClipRecord[] }>(`/clips${qs ? `?${qs}` : ""}`);
    return res.clips ?? [];
  }

  async getClip(id: string): Promise<ClipRecord | null> {
    try {
      const res = await this.requestJson<{ clip: ClipRecord }>(`/clips/${encodeURIComponent(id)}`);
      return res.clip ?? null;
    } catch {
      return null;
    }
  }

  async replay(clipId?: string): Promise<{ ok: boolean; clip?: ClipRecord }> {
    return this.requestJson("/playback/replay", {
      method: "POST",
      body: JSON.stringify(clipId ? { clipId } : {}),
    });
  }

  async stop(): Promise<{ ok: boolean; stopped: boolean; cleared: number }> {
    return this.requestJson("/playback/stop", { method: "POST" });
  }

  async skip(): Promise<{ ok: boolean; skipped: boolean; clipId?: string }> {
    return this.requestJson("/playback/skip", { method: "POST" });
  }

  async mute(): Promise<{ ok: boolean; muted: boolean }> {
    return this.requestJson("/playback/mute", { method: "POST" });
  }

  async unmute(): Promise<{ ok: boolean; muted: boolean }> {
    return this.requestJson("/playback/unmute", { method: "POST" });
  }

  async setMode(
    mode: VoiceMode,
    blockId?: string,
  ): Promise<{ ok: boolean; mode: VoiceMode; paneModes: Record<string, VoiceMode> }> {
    return this.requestJson("/playback/mode", {
      method: "POST",
      body: JSON.stringify(blockId ? { mode, blockId } : { mode }),
    });
  }

  async clearPaneMode(
    blockId: string,
  ): Promise<{ ok: boolean; mode: VoiceMode; paneModes: Record<string, VoiceMode> }> {
    return this.requestJson("/playback/mode", {
      method: "POST",
      body: JSON.stringify({ blockId, clearPane: true }),
    });
  }

  async getConfig(): Promise<{
    ok: boolean;
    config: RexVoiceConfig;
    configPath?: string;
    pocketVoices: string[];
  }> {
    return this.requestJson("/config", { method: "GET" });
  }

  async updateConfig(patch: ConfigUpdatePatch): Promise<{
    ok: boolean;
    config: RexVoiceConfig;
    health: DaemonHealth;
  }> {
    return this.requestJson("/config", {
      method: "POST",
      body: JSON.stringify(patch),
    });
  }

  async listDevices(): Promise<AudioDeviceInfo[]> {
    const res = await this.requestJson<{ devices: AudioDeviceInfo[] }>("/devices", { method: "GET" });
    return res.devices ?? [];
  }

  async listModels(url?: string): Promise<{
    ok: boolean;
    url: string;
    models: DiscoveredModelInfo[];
    error?: string;
  }> {
    const qs = url ? `?url=${encodeURIComponent(url)}` : "";
    return this.requestJson(`/models${qs}`, { method: "GET" }, 4000);
  }

  async catchup(): Promise<{ ok: boolean; queued: number; clipIds: string[] }> {
    return this.requestJson("/playback/catchup", { method: "POST" });
  }

  async shutdown(): Promise<{ ok: boolean }> {
    return this.requestJson("/shutdown", { method: "POST" });
  }

  async restartDaemon(opts: EnsureDaemonOptions = {}): Promise<boolean> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
    const before = await this.health(800);
    if (before) {
      try {
        await this.shutdown();
      } catch {
        // Daemon may have already exited.
      }
      const stopDeadline = Date.now() + timeoutMs;
      while (Date.now() < stopDeadline) {
        const current = await this.health(400);
        if (!current || current.pid !== before.pid) {
          break;
        }
        await sleep(50);
      }
      const stillRunning = await this.health(400);
      if (stillRunning && stillRunning.pid === before.pid) {
        return false;
      }
    }
    return this.ensureDaemon(opts);
  }
}
