import { randomBytes } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { basename } from "node:path";
import { UNSUPPORTED_PRESENCE } from "../audio/presence.js";
import { saveConfig } from "../config.js";
import type { ClipStore } from "../store/clip-store.js";
import type {
  ActiveRouteTarget,
  AudioPlayerAdapter,
  AudioSink,
  ClipRecord,
  ConfigUpdatePatch,
  DaemonHealth,
  DesktopPresenceAdapter,
  DesktopPresenceStatus,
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
  configPath?: string;
  store: ClipStore;
  tts: TtsAdapter;
  player: AudioPlayerAdapter;
  rexProbe: RexProbeAdapter;
  presenceProbe?: DesktopPresenceAdapter;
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
  readonly configPath?: string;
  readonly store: ClipStore;

  private readonly tts: TtsAdapter;
  private readonly player: AudioPlayerAdapter;
  private readonly rexProbe: RexProbeAdapter;
  private readonly presenceProbe?: DesktopPresenceAdapter;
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
    this.configPath = deps.configPath;
    this.store = deps.store;
    this.tts = deps.tts;
    this.player = deps.player;
    this.rexProbe = deps.rexProbe;
    this.presenceProbe = deps.presenceProbe;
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

  private async safeGetDesktopPresence(): Promise<DesktopPresenceStatus> {
    if (!this.presenceProbe) {
      return { ...UNSUPPORTED_PRESENCE };
    }
    try {
      return await this.presenceProbe.getStatus(this.config.audio.desktopIdleThresholdSec);
    } catch {
      return { ...UNSUPPORTED_PRESENCE };
    }
  }

  private isDesktopActiveForAuto(desktop: DesktopPresenceStatus): boolean {
    return this.config.audio.desktopPresenceInAuto !== false && desktop.available && desktop.active;
  }

  private computeActiveRoute(
    rexSpeaker: RexSpeakerStatus,
    desktop: DesktopPresenceStatus,
  ): ActiveRouteTarget {
    if (this.muted || this.mode === "off") return "silent";
    if (rexSpeaker.streaming) return "rex-speaker";
    if (this.mode === "on") return "local";
    if (this.isDesktopActiveForAuto(desktop)) return "local";
    return this.notifier.isConfigured() ? "ntfy" : "silent";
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
        const [rexStatus, desktop] = await Promise.all([
          this.safeGetSpeakerStatus(),
          this.safeGetDesktopPresence(),
        ]);
        this.lastRexStreaming = rexStatus.streaming;
        const desktopLocal = this.isDesktopActiveForAuto(desktop);
        if (!rexStatus.streaming && !desktopLocal && !this.notifier.isConfigured()) {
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

        const [rexStatus, desktop] = await Promise.all([
          this.safeGetSpeakerStatus(),
          this.safeGetDesktopPresence(),
        ]);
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
          (effectiveMode === "auto" && this.isDesktopActiveForAuto(desktop)) ||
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
      this.config.mode = mode;
    }
    return { mode: this.mode, paneModes: { ...this.paneModes } };
  }

  clearPaneMode(blockId: string): { mode: VoiceMode; paneModes: Record<string, VoiceMode> } {
    delete this.paneModes[blockId];
    return { mode: this.mode, paneModes: { ...this.paneModes } };
  }

  updateConfig(patch: ConfigUpdatePatch, opts: { persist?: boolean } = {}): RexVoiceConfig {
    if (patch.mode === "off" || patch.mode === "on" || patch.mode === "auto") {
      this.mode = patch.mode;
      this.config.mode = patch.mode;
    }

    if (patch.audio && typeof patch.audio === "object") {
      const a = patch.audio;
      if (typeof a.catchupOnRexReconnect === "boolean") {
        this.config.audio.catchupOnRexReconnect = a.catchupOnRexReconnect;
      }
      if (a.announceSource === "on-change" || a.announceSource === "always" || a.announceSource === "never") {
        this.config.audio.announceSource = a.announceSource;
      }
      if (typeof a.maxClips === "number" && Number.isFinite(a.maxClips) && a.maxClips >= 10) {
        this.config.audio.maxClips = Math.floor(a.maxClips);
      }
      if ("preferDevice" in a) {
        const dev = typeof a.preferDevice === "string" ? a.preferDevice.trim() : "";
        this.config.audio.preferDevice = dev || undefined;
      }
      if (typeof a.desktopPresenceInAuto === "boolean") {
        this.config.audio.desktopPresenceInAuto = a.desktopPresenceInAuto;
      }
      if (
        typeof a.desktopIdleThresholdSec === "number" &&
        Number.isFinite(a.desktopIdleThresholdSec) &&
        a.desktopIdleThresholdSec >= 10
      ) {
        this.config.audio.desktopIdleThresholdSec = Math.floor(a.desktopIdleThresholdSec);
      }
    }

    if (patch.tts && typeof patch.tts === "object") {
      const t = patch.tts;
      if (
        t.backend === "auto" ||
        t.backend === "pocket-tts" ||
        t.backend === "kokoro" ||
        t.backend === "say" ||
        t.backend === "http"
      ) {
        this.config.tts.backend = t.backend;
      }
      if (typeof t.idleTimeoutMs === "number" && Number.isFinite(t.idleTimeoutMs) && t.idleTimeoutMs >= 0) {
        this.config.tts.idleTimeoutMs = Math.floor(t.idleTimeoutMs);
      }
      if ("defaultVoice" in t) {
        const v = typeof t.defaultVoice === "string" ? t.defaultVoice.trim() : "";
        this.config.tts.defaultVoice = v || undefined;
      }
      if (t.agentVoices && typeof t.agentVoices === "object") {
        for (const [agent, voice] of Object.entries(t.agentVoices)) {
          if (typeof voice === "string" && voice.trim()) {
            this.config.tts.agentVoices[agent] = voice.trim();
          }
        }
      }
      if ("httpUrl" in t) {
        const u = typeof t.httpUrl === "string" ? t.httpUrl.trim() : "";
        this.config.tts.httpUrl = u || undefined;
      }
      if ("httpModel" in t) {
        const m = typeof t.httpModel === "string" ? t.httpModel.trim() : "";
        this.config.tts.httpModel = m || undefined;
      }
      if ("sayVoice" in t) {
        const sv = typeof t.sayVoice === "string" ? t.sayVoice.trim() : "";
        this.config.tts.sayVoice = sv || undefined;
      }
    }

    if (patch.summarize && typeof patch.summarize === "object") {
      const s = patch.summarize;
      if ("url" in s) {
        const u = typeof s.url === "string" ? s.url.trim() : "";
        this.config.summarize.url = u || undefined;
      }
      if ("model" in s) {
        const m = typeof s.model === "string" ? s.model.trim() : "";
        this.config.summarize.model = m || undefined;
      }
      if ("apiKey" in s) {
        const k = typeof s.apiKey === "string" ? s.apiKey.trim() : "";
        this.config.summarize.apiKey = k || undefined;
      }
      if ("prompt" in s) {
        const p = typeof s.prompt === "string" ? s.prompt.trim() : "";
        this.config.summarize.prompt = p || undefined;
      }
      if ("command" in s) {
        const c = typeof s.command === "string" ? s.command.trim() : "";
        this.config.summarize.command = c || undefined;
      }
      if ("timeoutMs" in s) {
        this.config.summarize.timeoutMs =
          typeof s.timeoutMs === "number" && Number.isFinite(s.timeoutMs) && s.timeoutMs > 0
            ? Math.floor(s.timeoutMs)
            : undefined;
      }
      if (typeof s.maxDirectChars === "number" && Number.isFinite(s.maxDirectChars) && s.maxDirectChars > 0) {
        this.config.summarize.maxDirectChars = Math.floor(s.maxDirectChars);
      }
      if (typeof s.maxSpokenChars === "number" && Number.isFinite(s.maxSpokenChars) && s.maxSpokenChars > 0) {
        this.config.summarize.maxSpokenChars = Math.floor(s.maxSpokenChars);
      }
    }

    if (patch.ntfy && typeof patch.ntfy === "object") {
      const n = patch.ntfy;
      if (typeof n.enabled === "boolean") {
        this.config.ntfy.enabled = n.enabled;
      }
      if (typeof n.serverUrl === "string" && n.serverUrl.trim()) {
        this.config.ntfy.serverUrl = n.serverUrl.trim();
      }
      if ("topic" in n) {
        const topic = typeof n.topic === "string" ? n.topic.trim() : "";
        this.config.ntfy.topic = topic || undefined;
      }
      if (
        n.priority === "min" ||
        n.priority === "low" ||
        n.priority === "default" ||
        n.priority === "high" ||
        n.priority === "urgent"
      ) {
        this.config.ntfy.priority = n.priority;
      }
    }

    if (opts.persist !== false && this.configPath) {
      saveConfig(this.config, this.configPath);
    }

    return this.config;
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
    const [rexSpeaker, desktopPresence] = await Promise.all([
      this.safeGetSpeakerStatus(),
      this.safeGetDesktopPresence(),
    ]);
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
      desktopPresence,
      activeRoute: this.computeActiveRoute(rexSpeaker, desktopPresence),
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
