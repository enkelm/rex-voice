import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AudioDeviceInfo } from "../audio/player.js";
import type {
  ClipRecord,
  ClipStatus,
  ConfigUpdatePatch,
  DaemonHealth,
  DiscoveredModelInfo,
  RexVoiceConfig,
  SpeakRequest,
  SpeakResponse,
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

  async listClips(filter: {
    limit?: number;
    status?: ClipStatus;
    agent?: string;
    sessionId?: string;
  } = {}): Promise<ClipRecord[]> {
    const params = new URLSearchParams();
    if (filter.limit !== undefined) params.set("limit", String(filter.limit));
    if (filter.status) params.set("status", filter.status);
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
}
