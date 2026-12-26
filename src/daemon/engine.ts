import { randomBytes } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { basename } from "node:path";
import type { ClipStore } from "../store/clip-store.js";
import type {
  AudioPlayerAdapter,
  AudioSink,
  ClipRecord,
  DaemonHealth,
  NotifierAdapter,
  RexProbeAdapter,
  RexSpeakerStatus,
  RexVoiceConfig,
  SpeakRequest,
  SpeakResponse,
  SpeakSource,
  TtsAdapter,
  VoiceMode,
} from "../types.js";

export interface VoiceDaemonEngineDeps {
  config: RexVoiceConfig;
  store: ClipStore;
  tts: TtsAdapter;
  player: AudioPlayerAdapter;
  rexProbe: RexProbeAdapter;
  notifier: NotifierAdapter;
  reconnectPollIntervalMs?: number;
  hostname?: string;
}

interface QueueItem {
  clipId: string;
  source: SpeakSource;
  forceSpeak: boolean;
  replay?: boolean;
}

const DEFAULT_RECONNECT_POLL_MS = 3000;

const OFFLINE_REX_STATUS: RexSpeakerStatus = {
  available: false,
  ready: false,
  streaming: false,
  playing: false,
};

export class VoiceDaemonEngine {
  readonly config: RexVoiceConfig;
  readonly store: ClipStore;

  private readonly tts: TtsAdapter;
  private readonly player: AudioPlayerAdapter;
  private readonly rexProbe: RexProbeAdapter;
  private readonly notifier: NotifierAdapter;
  private readonly hostLabel: string;
  private readonly startedAt = Date.now();

  private mode: VoiceMode;
  private muted = false;
  private paneModes: Record<string, VoiceMode> = {};
  private queue: QueueItem[] = [];
  private playingClipId?: string;
  private playingSink?: AudioSink;
  private currentAbortController?: AbortController;
  private draining = false;
  private isShutdown = false;
  private readonly inFlightTurns = new Set<string>();
  private readonly lastMcpSpeakByBlock = new Map<string, { clipId: string; at: number }>();
  private lastAnnouncedSourceKey?: string;
  private readonly idleWaiters = new Set<() => void>();

  private lastRexStreaming?: boolean;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(deps: VoiceDaemonEngineDeps) {
    this.config = deps.config;
    this.store = deps.store;
    this.tts = deps.tts;
    this.player = deps.player;
    this.rexProbe = deps.rexProbe;
    this.notifier = deps.notifier;
    this.hostLabel = deps.hostname ?? osHostname();
    this.mode = deps.config.mode;

    const intervalMs = deps.reconnectPollIntervalMs ?? DEFAULT_RECONNECT_POLL_MS;
    this.reconnectTimer = setInterval(() => {
      void this.pollReconnect();
    }, intervalMs);
    this.reconnectTimer.unref();
  }

  private resolveEffectiveMode(blockId?: string): VoiceMode {
    if (blockId && this.paneModes[blockId] !== undefined) {
      return this.paneModes[blockId]!;
    }
    return this.mode;
  }

  audioUrlFor(clipId: string): string {
    return `http://${this.config.host}:${this.config.port}/clips/${clipId}/audio`;
  }

  private makeClipId(): string {
    return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  }

  private async safeGetSpeakerStatus(): Promise<RexSpeakerStatus> {
    try {
      const status = await this.rexProbe.getSpeakerStatus();
      return status;
    } catch {
      return { ...OFFLINE_REX_STATUS };
    }
  }

  private buildSkippedClip(req: SpeakRequest, source: SpeakSource): ClipRecord {
    return {
      id: "",
      createdAt: new Date().toISOString(),
      agent: req.agent?.trim() || "agent",
      sessionId: req.sessionId,
      blockId: req.blockId,
      cwd: req.cwd,
      host: this.hostLabel,
      text: req.text.trim(),
      rawText: req.rawText,
      mimeType: "audio/wav",
      status: "played",
      sink: "none",
      turnKey: req.turnKey,
      source,
    };
  }

  async speak(req: SpeakRequest): Promise<SpeakResponse> {
    const source: SpeakSource = req.source ?? "http";
    const text = req.text.trim();
    const agent = req.agent?.trim() || "agent";

    if (!text) {
      return {
        clip: this.buildSkippedClip(req, source),
        audioUrl: "",
        skipped: true,
        reason: "empty-text",
      };
    }

    // 1. Turn deduplication for hook calls (exact turnKey OR recent MCP voice_reply on same Rex pane).
    if (source === "hook") {
      if (req.turnKey && (this.store.hasTurnSpoken(req.turnKey) || this.inFlightTurns.has(req.turnKey))) {
        const existingId = this.store.getTurnClipId(req.turnKey);
        const existing = existingId ? this.store.get(existingId) : undefined;
        const clip = existing ?? this.buildSkippedClip(req, source);
        return {
          clip,
          audioUrl: clip.id ? this.audioUrlFor(clip.id) : "",
          deduped: true,
          skipped: true,
          reason: "turn-already-spoken",
        };
      }

      if (req.blockId) {
        const recentMcp = this.lastMcpSpeakByBlock.get(req.blockId);
        if (recentMcp && Date.now() - recentMcp.at < 30_000) {
          const existing = this.store.get(recentMcp.clipId);
          const clip = existing ?? this.buildSkippedClip(req, source);
          return {
            clip,
            audioUrl: clip.id ? this.audioUrlFor(clip.id) : "",
            deduped: true,
            skipped: true,
            reason: "recent-mcp-reply",
          };
        }
      }
    }

    // 2. Policy check for hook calls.
    if (source === "hook") {
      const effectiveMode = this.resolveEffectiveMode(req.blockId);
      if (effectiveMode === "off") {
        return {
          clip: this.buildSkippedClip(req, source),
          audioUrl: "",
          skipped: true,
          reason: "mode-off",
        };
      }
      if (effectiveMode === "auto" && !req.forceSpeak) {
        const rexStatus = await this.safeGetSpeakerStatus();
        this.lastRexStreaming = rexStatus.streaming;
        if (!rexStatus.streaming && !this.notifier.isConfigured()) {
          return {
            clip: this.buildSkippedClip(req, source),
            audioUrl: "",
            skipped: true,
            reason: "rex-speaker-not-streaming",
          };
        }
      }
    }

    // 3. Synthesize into persistent clip archive.
    const id = this.makeClipId();
    const voice = req.voice ?? this.config.tts.agentVoices[agent] ?? this.config.tts.defaultVoice;
    const outputPath = this.store.clipAudioPath(id, "wav");
    const synthesisText = this.formatSpeechWithSource(agent, req.cwd, text, source);

    if (req.turnKey) {
      this.inFlightTurns.add(req.turnKey);
    }

    let synthResult;
    try {
      synthResult = await this.tts.synthesize(synthesisText, {
        voice,
        outputPath,
      });
    } catch (err) {
      const failedClip: ClipRecord = {
        id,
        createdAt: new Date().toISOString(),
        agent,
        sessionId: req.sessionId,
        blockId: req.blockId,
        cwd: req.cwd,
        host: this.hostLabel,
        voice,
        text,
        rawText: req.rawText,
        mimeType: "audio/wav",
        status: "failed",
        sink: "none",
        turnKey: req.turnKey,
        source,
        error: err instanceof Error ? err.message : String(err),
      };
      this.store.add(failedClip);
      throw err;
    } finally {
      if (req.turnKey) {
        this.inFlightTurns.delete(req.turnKey);
      }
    }

    const autoplay = req.autoplay !== false;
    const clip: ClipRecord = {
      id,
      createdAt: new Date().toISOString(),
      agent,
      sessionId: req.sessionId,
      blockId: req.blockId,
      cwd: req.cwd,
      host: this.hostLabel,
      voice,
      backend: synthResult.backend,
      text,
      rawText: req.rawText,
      durationMs: synthResult.durationMs,
      audioPath: synthResult.audioPath,
      mimeType: synthResult.mimeType || "audio/wav",
      status: autoplay ? "queued" : "played",
      sink: autoplay ? undefined : "none",
      turnKey: req.turnKey,
      source,
    };

    const saved = this.store.add(clip);
    if (req.turnKey) {
      this.store.markTurnSpoken(req.turnKey, saved.id);
    }
    if (source === "mcp" && req.blockId) {
      this.lastMcpSpeakByBlock.set(req.blockId, { clipId: saved.id, at: Date.now() });
    }
    this.store.prune(this.config.audio.maxClips);

    const audioUrl = this.audioUrlFor(saved.id);

    if (!autoplay) {
      return { clip: saved, audioUrl };
    }

    const item: QueueItem = {
      clipId: saved.id,
      source,
      forceSpeak: Boolean(req.forceSpeak),
    };
    if (req.priority === "high") {
      this.queue.unshift(item);
    } else {
      this.queue.push(item);
    }

    void this.drainQueue();
    return { clip: saved, audioUrl };
  }

  private async drainQueue(): Promise<void> {
    if (this.draining || this.isShutdown) return;
    this.draining = true;

    try {
      while (!this.isShutdown && this.queue.length > 0) {
        const item = this.queue.shift()!;
        const clip = this.store.get(item.clipId);
        if (!clip || !clip.audioPath) continue;

        const rexStatus = await this.safeGetSpeakerStatus();
        this.lastRexStreaming = rexStatus.streaming;
        const effectiveMode = this.resolveEffectiveMode(clip.blockId);

        if (this.muted) {
          this.store.update(clip.id, { status: "unheard", sink: "unheard" });
          continue;
        }

        if (rexStatus.streaming) {
          await this.playClip(clip, rexStatus.device || "Rex Speaker", "rex-speaker");
          continue;
        }

        if (
          effectiveMode === "on" ||
          item.source === "mcp" ||
          item.source === "cli" ||
          item.forceSpeak ||
          item.replay
        ) {
          await this.playClip(clip, this.config.audio.preferDevice, "local");
          continue;
        }

        // Away / no live sink: archive as unheard and notify once if configured.
        const unheardClip = this.store.update(clip.id, { status: "unheard", sink: "unheard" }) ?? clip;
        if (this.notifier.isConfigured() && !unheardClip.notifiedAt) {
          const clickUrl = this.buildNotifyClickUrl(unheardClip);
          try {
            const res = await this.notifier.notify(unheardClip, { clickUrl });
            if (res.sent) {
              this.store.update(unheardClip.id, { notifiedAt: new Date().toISOString() });
            }
          } catch {
            // Never stall playback loop on notification errors.
          }
        }
      }
    } finally {
      this.draining = false;
      if (!this.isShutdown && this.queue.length > 0) {
        void this.drainQueue();
      } else {
        this.notifyIdleWaiters();
      }
    }
  }

  private buildNotifyClickUrl(clip: ClipRecord): string | undefined {
    const base = this.config.ntfy.clipBaseUrl?.trim().replace(/\/+$/, "");
    if (base) return `${base}/clips/${clip.id}/audio`;
    return undefined;
  }

  private formatSpeechWithSource(
    agent: string,
    cwd: string | undefined,
    text: string,
    source: SpeakSource,
  ): string {
    const mode = this.config.audio.announceSource ?? "on-change";
    if (mode === "never" || source === "cli") {
      return text;
    }
    const project = cwd?.trim() ? basename(cwd.trim().replace(/[\\/]+$/, "")) : "";
    const cleanProject = project && project !== "/" && project !== "." ? project : "";
    const sourceKey = `${agent}:${cleanProject}`;
    const shouldAnnounce = mode === "always" || this.lastAnnouncedSourceKey !== sourceKey;
    this.lastAnnouncedSourceKey = sourceKey;
    if (!shouldAnnounce) {
      return text;
    }
    const prefix = cleanProject ? `${agent} in ${cleanProject}.` : `${agent}.`;
    return `${prefix} ${text}`;
  }

  private async playClip(
    clip: ClipRecord,
    device: string | undefined,
    sink: AudioSink,
  ): Promise<void> {
    this.playingClipId = clip.id;
    this.playingSink = sink;
    this.store.update(clip.id, { status: "playing", sink });

    const abortController = new AbortController();
    this.currentAbortController = abortController;

    try {
      await this.player.play(clip.audioPath!, {
        device,
        signal: abortController.signal,
      });
      this.store.update(clip.id, { status: "played", sink });
    } catch (err) {
      if (abortController.signal.aborted) {
        this.store.update(clip.id, { status: "played", sink });
      } else {
        this.store.update(clip.id, {
          status: "failed",
          sink,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (this.playingClipId === clip.id) {
        this.playingClipId = undefined;
        this.playingSink = undefined;
      }
      if (this.currentAbortController === abortController) {
        this.currentAbortController = undefined;
      }
    }
  }

  replay(clipId?: string): ClipRecord | undefined {
    const clip = clipId ? this.store.get(clipId) : this.store.latest();
    if (!clip || !clip.audioPath) return undefined;

    this.store.update(clip.id, { status: "queued" });
    this.queue.unshift({
      clipId: clip.id,
      source: "cli",
      forceSpeak: true,
      replay: true,
    });
    void this.drainQueue();
    return this.store.get(clip.id) ?? clip;
  }

  stop(): { stopped: boolean; cleared: number } {
    const clearedItems = this.queue.splice(0, this.queue.length);
    for (const item of clearedItems) {
      this.store.update(item.clipId, { status: "unheard", sink: "unheard" });
    }
    const wasPlaying = this.playingClipId !== undefined || this.player.isPlaying();
    this.currentAbortController?.abort();
    this.player.stop();
    return { stopped: wasPlaying || clearedItems.length > 0, cleared: clearedItems.length };
  }

  skip(): { skipped: boolean; clipId?: string } {
    const clipId = this.playingClipId;
    if (!clipId && !this.player.isPlaying()) {
      return { skipped: false };
    }
    this.currentAbortController?.abort();
    this.player.stop();
    return { skipped: true, clipId };
  }

  setMuted(muted: boolean): boolean {
    this.muted = muted;
    return this.muted;
  }

  setMode(
    mode: VoiceMode,
    blockId?: string,
  ): { mode: VoiceMode; paneModes: Record<string, VoiceMode> } {
    if (blockId) {
      this.paneModes[blockId] = mode;
    } else {
      this.mode = mode;
    }
    return { mode: this.mode, paneModes: { ...this.paneModes } };
  }

  async catchup(opts: { forceSpeak?: boolean } = {}): Promise<{ queued: number; clipIds: string[] }> {
    const unheard = this.store.list({ status: "unheard" }).reverse(); // oldest first
    const alreadyQueued = new Set(this.queue.map((q) => q.clipId));
    const clipIds: string[] = [];

    for (const clip of unheard) {
      if (!clip.audioPath) continue;
      if (clip.id === this.playingClipId || alreadyQueued.has(clip.id)) continue;

      this.store.update(clip.id, { status: "queued" });
      this.queue.push({
        clipId: clip.id,
        source: clip.source ?? "cli",
        forceSpeak: opts.forceSpeak ?? true,
      });
      alreadyQueued.add(clip.id);
      clipIds.push(clip.id);
    }

    if (clipIds.length > 0) {
      void this.drainQueue();
    }

    return { queued: clipIds.length, clipIds };
  }

  async health(): Promise<DaemonHealth> {
    const rexSpeaker = await this.safeGetSpeakerStatus();
    const unheardCount = this.store.list({ status: "unheard" }).length;
    return {
      ok: !this.isShutdown,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      mode: this.mode,
      muted: this.muted,
      paneModes: { ...this.paneModes },
      queueLength: this.queue.length,
      unheardCount,
      playingClipId: this.playingClipId,
      tts: this.tts.status(),
      rexSpeaker,
      dataDir: this.config.dataDir,
      port: this.config.port,
    };
  }

  async waitForIdle(): Promise<void> {
    if (!this.draining && this.queue.length === 0 && !this.playingClipId) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  private notifyIdleWaiters(): void {
    if (this.draining || this.queue.length > 0 || this.playingClipId) return;
    for (const resolve of this.idleWaiters) {
      resolve();
    }
    this.idleWaiters.clear();
  }

  private async pollReconnect(): Promise<void> {
    if (this.isShutdown || this.muted) return;

    const playingOnRex = this.playingSink === "rex-speaker";
    const wantCatchup =
      this.config.audio.catchupOnRexReconnect &&
      this.store.list({ status: "unheard", limit: 1 }).length > 0;
    if (!playingOnRex && !wantCatchup) return;

    const status = await this.safeGetSpeakerStatus();
    const wasStreaming = this.lastRexStreaming;
    this.lastRexStreaming = status.streaming;

    // If Rex Speaker disconnects mid-clip (e.g. user quit/locked Rex iOS), stop immediately.
    if (playingOnRex && !status.streaming) {
      this.stop();
      return;
    }

    if (wantCatchup && wasStreaming === false && status.streaming === true) {
      await this.catchup({ forceSpeak: false });
    }
  }

  async shutdown(): Promise<void> {
    if (this.isShutdown) return;
    this.isShutdown = true;

    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    this.queue.length = 0;
    this.currentAbortController?.abort();
    this.player.stop();

    try {
      await this.tts.unload();
    } catch {
      // Best-effort unload on shutdown.
    }

    this.notifyIdleWaiters();
  }
}
