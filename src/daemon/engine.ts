import { randomBytes } from "node:crypto";
import { copyFile, readFile, rm } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { basename } from "node:path";
import { isValidCueName, resolveCueAudioPath } from "../audio/cues.js";
import { UNSUPPORTED_PRESENCE } from "../audio/presence.js";
import { concatWavFiles, type WavConcatItem } from "../audio/wav.js";
import { saveConfig } from "../config.js";
import { condenseForSpeech } from "../hooks/condense.js";
import {
  applyPronunciations,
  loadProjectConfig,
  mergeSummarizeConfig,
  resolveVoice,
} from "../project-config.js";
import type { ClipStore } from "../store/clip-store.js";
import type {
  ActiveRouteTarget,
  AskRequest,
  AskResponse,
  AudioPlayerAdapter,
  AudioSink,
  BriefingRequest,
  BriefingResponse,
  ClipRecord,
  ConfigUpdatePatch,
  CueRequest,
  CueResponse,
  DaemonHealth,
  DesktopPresenceAdapter,
  DesktopPresenceStatus,
  NotifierAdapter,
  NtfyAction,
  PresenceSnapshot,
  PromptRecord,
  ReadRequest,
  ReadResponse,
  RexProbeAdapter,
  RexSpeakerStatus,
  RexVoiceConfig,
  SpeakPriority,
  SpeakRequest,
  SpeakResponse,
  SpeakSource,
  SpeechSegment,
  SttAdapter,
  SynthesizeResult,
  TranscribeOptions,
  TranscribeResult,
  TtsAdapter,
  VoiceEvent,
  VoiceEventType,
  VoiceMode,
} from "../types.js";
import { generateBriefingText } from "./briefing.js";
import {
  PromptStore,
  type PromptListFilter,
  type PromptRespondResult,
} from "./prompts.js";
import { normalizeSpeechSegments, prepareReadAloudChunks } from "./read-aloud.js";

export interface VoiceDaemonEngineDeps {
  config: RexVoiceConfig;
  configPath?: string;
  store: ClipStore;
  tts: TtsAdapter;
  stt?: SttAdapter;
  player: AudioPlayerAdapter;
  rexProbe: RexProbeAdapter;
  presenceProbe?: DesktopPresenceAdapter;
  notifier: NotifierAdapter;
  prompts?: PromptStore;
  reconnectPollIntervalMs?: number;
  hostname?: string;
}

interface QueueItem {
  clipId: string;
  source: SpeakSource;
  forceSpeak: boolean;
  priority: SpeakPriority;
  replaceKey?: string;
  expiresAt?: number;
  replay?: boolean;
  suppressAutoNotify?: boolean;
}

interface SpeakInternalOptions {
  suppressAutoNotify?: boolean;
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
  private readonly stt?: SttAdapter;
  private readonly player: AudioPlayerAdapter;
  private readonly rexProbe: RexProbeAdapter;
  private readonly presenceProbe?: DesktopPresenceAdapter;
  private readonly notifier: NotifierAdapter;
  private readonly prompts: PromptStore;
  private readonly ownPrompts: boolean;
  private readonly hostLabel: string;
  private readonly startedAt = Date.now();

  private mode: VoiceMode;
  private muted = false;
  private paneModes: Record<string, VoiceMode> = {};
  private queue: QueueItem[] = [];
  private playingClipId?: string;
  private playingPriority?: SpeakPriority;
  private playingSink?: AudioSink;
  private currentAbortController?: AbortController;
  private draining = false;
  private isShutdown = false;
  private readonly inFlightTurns = new Set<string>();
  private readonly lastMcpSpeakByBlock = new Map<string, { clipId: string; at: number }>();
  private lastAnnouncedSourceKey?: string;
  private readonly idleWaiters = new Set<() => void>();
  private readonly eventListeners = new Set<(event: VoiceEvent) => void>();

  private lastRexStreaming?: boolean;
  private lastPresenceSignature?: string;
  private lastActiveRoute?: ActiveRouteTarget;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(deps: VoiceDaemonEngineDeps) {
    this.config = deps.config;
    this.configPath = deps.configPath;
    this.store = deps.store;
    this.tts = deps.tts;
    this.stt = deps.stt;
    this.player = deps.player;
    this.rexProbe = deps.rexProbe;
    this.presenceProbe = deps.presenceProbe;
    this.notifier = deps.notifier;
    this.hostLabel = deps.hostname ?? osHostname();
    this.mode = deps.config.mode;

    if (deps.prompts) {
      this.prompts = deps.prompts;
      this.ownPrompts = false;
    } else {
      this.ownPrompts = true;
      this.prompts = new PromptStore({
        onChange: (prompt, kind) => {
          if (kind === "created") {
            this.emitEvent("prompt.created", { prompt });
          } else if (kind === "resolved") {
            this.emitEvent("prompt.resolved", { prompt });
          }
        },
      });
    }

    const intervalMs = deps.reconnectPollIntervalMs ?? DEFAULT_RECONNECT_POLL_MS;
    this.reconnectTimer = setInterval(() => {
      void this.pollReconnect();
    }, intervalMs);
    this.reconnectTimer.unref();
  }

  onEvent(listener: (event: VoiceEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  emitEvent(type: VoiceEventType, data: Record<string, unknown>): void {
    if (this.eventListeners.size === 0) return;
    const event: VoiceEvent = {
      type,
      timestamp: new Date().toISOString(),
      data,
    };
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // Never allow a subscriber error to disrupt the engine.
      }
    }
  }

  private emitQueueChanged(): void {
    this.emitEvent("queue.changed", {
      queueLength: this.queue.length,
      playingClipId: this.playingClipId,
    });
  }

  private emitRouteChanged(activeRoute: ActiveRouteTarget): void {
    this.lastActiveRoute = activeRoute;
    this.emitEvent("route.changed", {
      activeRoute,
      mode: this.mode,
      muted: this.muted,
    });
  }

  private updateClip(
    id: string,
    patch: Partial<ClipRecord>,
    emitUpdate = true,
  ): ClipRecord | undefined {
    const updated = this.store.update(id, patch);
    if (updated && emitUpdate) {
      this.emitEvent("clip.updated", { clip: updated });
    }
    return updated;
  }

  private checkPresenceAndRouteChange(
    rexSpeaker: RexSpeakerStatus,
    desktop: DesktopPresenceStatus,
    activeRoute: ActiveRouteTarget,
  ): void {
    const presenceSig = `${rexSpeaker.streaming}:${desktop.available}:${desktop.active}:${desktop.reason}:${desktop.micInUse ?? ""}`;
    if (this.lastPresenceSignature !== undefined && this.lastPresenceSignature !== presenceSig) {
      this.emitEvent("presence.changed", {
        rexSpeaker,
        desktopPresence: desktop,
        activeRoute,
      });
    }
    this.lastPresenceSignature = presenceSig;

    if (this.lastActiveRoute !== undefined && this.lastActiveRoute !== activeRoute) {
      this.emitRouteChanged(activeRoute);
    } else {
      this.lastActiveRoute = activeRoute;
    }
  }

  private resolveEffectiveMode(blockId?: string, cwd?: string): VoiceMode {
    if (blockId && this.paneModes[blockId] !== undefined) {
      return this.paneModes[blockId]!;
    }
    if (cwd) {
      const proj = loadProjectConfig(cwd);
      if (proj.mode) {
        return proj.mode;
      }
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
      return await this.presenceProbe.getStatus({
        idleThresholdSec: this.config.audio.desktopIdleThresholdSec,
        suppressDuringMicUse: this.config.audio.suppressDuringMicUse,
      });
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

  async presence(): Promise<PresenceSnapshot> {
    const [rexSpeaker, desktopPresence] = await Promise.all([
      this.safeGetSpeakerStatus(),
      this.safeGetDesktopPresence(),
    ]);
    const activeRoute = this.computeActiveRoute(rexSpeaker, desktopPresence);
    this.checkPresenceAndRouteChange(rexSpeaker, desktopPresence, activeRoute);
    return {
      rexSpeaker,
      desktopPresence,
      activeRoute,
      mode: this.mode,
      muted: this.muted,
    };
  }

  private buildSkippedClip(req: SpeakRequest, source: SpeakSource, textOverride?: string): ClipRecord {
    return {
      id: "",
      createdAt: new Date().toISOString(),
      agent: req.agent?.trim() || "agent",
      sessionId: req.sessionId,
      blockId: req.blockId,
      cwd: req.cwd,
      host: this.hostLabel,
      text: (textOverride ?? req.text ?? "").trim(),
      rawText: req.rawText,
      mimeType: "audio/wav",
      status: "played",
      sink: "none",
      turnKey: req.turnKey,
      source,
      kind: req.kind ?? "speech",
      ...(req.title?.trim() ? { title: req.title.trim() } : {}),
      ...(req.replaceKey?.trim() ? { replaceKey: req.replaceKey.trim() } : {}),
      priority: req.priority ?? "normal",
    };
  }

  async speak(req: SpeakRequest): Promise<SpeakResponse> {
    return this.speakInternal(req);
  }

  private async speakInternal(
    req: SpeakRequest,
    internalOpts: SpeakInternalOptions = {},
  ): Promise<SpeakResponse> {
    const source: SpeakSource = req.source ?? "http";
    const agent = req.agent?.trim() || "agent";
    const priority: SpeakPriority = req.priority ?? "normal";
    const normalizedSegments =
      req.segments && req.segments.length > 0 ? normalizeSpeechSegments(req.segments) : [];

    let text = (req.text ?? "").trim();
    if (!text && normalizedSegments.length > 0) {
      text = normalizedSegments.map((seg) => seg.text).join(" ");
    }

    const projCfg = loadProjectConfig(req.cwd);
    const persistRawText = projCfg.persistRawText !== false;
    const makeSkippedClip = (t?: string): ClipRecord => {
      const clip = this.buildSkippedClip(req, source, t);
      if (!persistRawText) {
        delete clip.rawText;
      }
      return clip;
    };

    if (!text && normalizedSegments.length === 0) {
      return {
        clip: makeSkippedClip(text),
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
        const clip = existing ?? makeSkippedClip(text);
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
          const clip = existing ?? makeSkippedClip(text);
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
      const effectiveMode = this.resolveEffectiveMode(req.blockId, req.cwd);
      if (effectiveMode === "off" && !req.forceSpeak && priority !== "urgent") {
        return {
          clip: makeSkippedClip(text),
          audioUrl: "",
          skipped: true,
          reason: "mode-off",
        };
      }
      if (effectiveMode === "auto" && !req.forceSpeak && priority !== "urgent") {
        const [rexStatus, desktop] = await Promise.all([
          this.safeGetSpeakerStatus(),
          this.safeGetDesktopPresence(),
        ]);
        this.lastRexStreaming = rexStatus.streaming;
        const activeRoute = this.computeActiveRoute(rexStatus, desktop);
        this.checkPresenceAndRouteChange(rexStatus, desktop, activeRoute);
        const desktopLocal = this.isDesktopActiveForAuto(desktop);
        if (!rexStatus.streaming && !desktopLocal && !this.notifier.isConfigured()) {
          return {
            clip: makeSkippedClip(text),
            audioUrl: "",
            skipped: true,
            reason: "rex-speaker-not-streaming",
          };
        }
      }
    }

    // 2b. Optional daemon-side condensing for single-text speech.
    const effectiveCondense = req.condense ?? projCfg.condense;
    const effectiveStyle = req.style ?? projCfg.style;
    let rawText = req.rawText;
    if (
      normalizedSegments.length === 0 &&
      (effectiveCondense === "always" || effectiveCondense === "auto")
    ) {
      const mergedSummarize = mergeSummarizeConfig(this.config.summarize, projCfg);
      const condensed = await condenseForSpeech(text, mergedSummarize, {
        mode: effectiveCondense,
        style: effectiveStyle,
      });
      if (condensed.trim()) {
        if (!rawText && condensed !== text) {
          rawText = text;
        }
        text = condensed.trim();
      }
    }
    if (!persistRawText) {
      rawText = undefined;
    }

    // 3. Synthesize into persistent clip archive.
    const id = this.makeClipId();
    const voice = resolveVoice(req.voice, agent, projCfg, this.config.tts);
    const effectiveCue = req.cue ?? projCfg.cue;
    const outputPath = this.store.clipAudioPath(id, "wav");
    const kind = req.kind ?? "speech";
    const title = req.title?.trim() || undefined;
    const replaceKey = req.replaceKey?.trim() || undefined;

    if (req.turnKey) {
      this.inFlightTurns.add(req.turnKey);
    }

    let synthResult: SynthesizeResult;
    try {
      synthResult = await this.synthesizeClipAudio({
        id,
        text,
        agent,
        cwd: req.cwd,
        source,
        kind,
        voice,
        cue: effectiveCue,
        segments: normalizedSegments,
        pronunciations: projCfg.pronunciations,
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
        rawText,
        mimeType: "audio/wav",
        status: "failed",
        sink: "none",
        turnKey: req.turnKey,
        source,
        kind,
        ...(title ? { title } : {}),
        ...(replaceKey ? { replaceKey } : {}),
        priority,
        error: err instanceof Error ? err.message : String(err),
      };
      const savedFailed = this.store.add(failedClip);
      this.emitEvent("clip.created", { clip: savedFailed });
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
      rawText,
      durationMs: synthResult.durationMs,
      audioPath: synthResult.audioPath,
      mimeType: synthResult.mimeType || "audio/wav",
      status: autoplay ? "queued" : "played",
      sink: autoplay ? undefined : "none",
      turnKey: req.turnKey,
      source,
      kind,
      ...(title ? { title } : {}),
      ...(replaceKey ? { replaceKey } : {}),
      priority,
    };

    const saved = this.store.add(clip);
    this.emitEvent("clip.created", { clip: saved });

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

    const expiresAt =
      typeof req.ttlMs === "number" && Number.isFinite(req.ttlMs) && req.ttlMs > 0
        ? Date.now() + req.ttlMs
        : undefined;

    const item: QueueItem = {
      clipId: saved.id,
      source,
      forceSpeak: Boolean(req.forceSpeak),
      priority,
      replaceKey,
      expiresAt,
      suppressAutoNotify: internalOpts.suppressAutoNotify,
    };

    this.enqueueItem(item);
    void this.drainQueue();
    return { clip: saved, audioUrl };
  }

  private async synthesizeClipAudio(opts: {
    id: string;
    text: string;
    agent: string;
    cwd?: string;
    source: SpeakSource;
    kind: ClipRecord["kind"];
    voice?: string;
    cue?: SpeakRequest["cue"];
    segments: SpeechSegment[];
    pronunciations?: Record<string, string>;
    outputPath: string;
  }): Promise<SynthesizeResult> {
    const {
      id,
      text,
      agent,
      cwd,
      source,
      kind,
      voice,
      cue,
      segments,
      pronunciations,
      outputPath,
    } = opts;
    const tempFiles: string[] = [];

    try {
      if (segments.length > 0) {
        const concatItems: WavConcatItem[] = [];
        let firstSegPath: string | undefined;
        let firstMimeType = "audio/wav";
        let lastBackend = this.tts.name;
        let totalDurationMs = 0;

        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          const segCue = seg.cue ?? (i === 0 ? cue : undefined);
          if (segCue && isValidCueName(segCue)) {
            concatItems.push({
              path: resolveCueAudioPath(segCue, this.config.dataDir),
              pauseAfterMs: 120,
            });
          }

          const segPath = this.store.clipAudioPath(`${id}-seg-${i}`, "wav");
          tempFiles.push(segPath);
          const segText = applyPronunciations(seg.text, pronunciations);
          const segRes = await this.tts.synthesize(segText, {
            voice: seg.voice ?? voice,
            outputPath: segPath,
          });
          if (!firstSegPath) {
            firstSegPath = segRes.audioPath;
            firstMimeType = segRes.mimeType || "audio/wav";
          }
          lastBackend = segRes.backend;
          totalDurationMs += segRes.durationMs;

          const pauseAfterMs =
            seg.pauseMs !== undefined ? seg.pauseMs : i < segments.length - 1 ? 180 : 0;
          concatItems.push({
            path: segRes.audioPath,
            pauseAfterMs,
          });
        }

        try {
          const merged = await concatWavFiles(concatItems, outputPath);
          return {
            audioPath: merged.audioPath,
            durationMs: merged.durationMs,
            mimeType: merged.mimeType,
            backend: lastBackend,
          };
        } catch {
          // Graceful fallback when TTS backend produces non-PCM or test placeholder bytes.
          if (firstSegPath) {
            await copyFile(firstSegPath, outputPath);
          }
          return {
            audioPath: outputPath,
            durationMs: totalDurationMs,
            mimeType: firstMimeType,
            backend: lastBackend,
          };
        }
      }

      const skipSourcePrefix = kind === "briefing" || kind === "read" || kind === "prompt";
      const baseSynthesisText = skipSourcePrefix
        ? text
        : this.formatSpeechWithSource(agent, cwd, text, source);
      const synthesisText = applyPronunciations(baseSynthesisText, pronunciations);

      if (cue && isValidCueName(cue)) {
        const speechTempPath = this.store.clipAudioPath(`${id}-speech`, "wav");
        tempFiles.push(speechTempPath);
        const speechRes = await this.tts.synthesize(synthesisText, {
          voice,
          outputPath: speechTempPath,
        });
        const cuePath = resolveCueAudioPath(cue, this.config.dataDir);
        try {
          const merged = await concatWavFiles(
            [
              { path: cuePath, pauseAfterMs: 120 },
              { path: speechRes.audioPath },
            ],
            outputPath,
          );
          return {
            audioPath: merged.audioPath,
            durationMs: merged.durationMs,
            mimeType: merged.mimeType,
            backend: speechRes.backend,
          };
        } catch {
          // Graceful fallback when TTS backend produces non-PCM or test placeholder bytes.
          await copyFile(speechRes.audioPath, outputPath);
          return {
            audioPath: outputPath,
            durationMs: speechRes.durationMs,
            mimeType: speechRes.mimeType || "audio/wav",
            backend: speechRes.backend,
          };
        }
      }

      return await this.tts.synthesize(synthesisText, {
        voice,
        outputPath,
      });
    } finally {
      for (const tempPath of tempFiles) {
        await rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  private enqueueItem(item: QueueItem): void {
    let replacedInPlace = false;
    if (item.replaceKey) {
      const existingIdx = this.queue.findIndex((q) => q.replaceKey === item.replaceKey);
      if (existingIdx >= 0) {
        const superseded = this.queue[existingIdx]!;
        this.updateClip(superseded.clipId, { status: "played", sink: "none" });
        if (item.priority === "urgent") {
          this.queue.splice(existingIdx, 1);
        } else {
          this.queue[existingIdx] = item;
          replacedInPlace = true;
        }
      }
    }

    if (!replacedInPlace) {
      if (item.priority === "urgent") {
        this.queue.unshift(item);
      } else if (item.priority === "high") {
        const insertIdx = this.queue.findIndex((q) => q.priority !== "urgent");
        if (insertIdx < 0) {
          this.queue.push(item);
        } else {
          this.queue.splice(insertIdx, 0, item);
        }
      } else {
        this.queue.push(item);
      }
    }

    this.emitQueueChanged();

    if (
      item.priority === "urgent" &&
      this.playingClipId !== undefined &&
      this.playingPriority !== "urgent"
    ) {
      this.skip();
    }
  }

  private async drainQueue(): Promise<void> {
    if (this.draining || this.isShutdown) return;
    this.draining = true;

    try {
      while (!this.isShutdown && this.queue.length > 0) {
        const item = this.queue.shift()!;
        const clip = this.store.get(item.clipId);
        if (!clip || !clip.audioPath) {
          this.emitQueueChanged();
          continue;
        }

        if (item.expiresAt !== undefined && Date.now() > item.expiresAt) {
          this.updateClip(clip.id, { status: "unheard", sink: "unheard" });
          this.emitQueueChanged();
          continue;
        }

        const [rexStatus, desktop] = await Promise.all([
          this.safeGetSpeakerStatus(),
          this.safeGetDesktopPresence(),
        ]);
        this.lastRexStreaming = rexStatus.streaming;
        const activeRoute = this.computeActiveRoute(rexStatus, desktop);
        this.checkPresenceAndRouteChange(rexStatus, desktop, activeRoute);
        const effectiveMode = this.resolveEffectiveMode(clip.blockId, clip.cwd);

        if (this.muted) {
          this.updateClip(clip.id, { status: "unheard", sink: "unheard" });
          this.emitQueueChanged();
          continue;
        }

        if (rexStatus.streaming) {
          await this.playClip(clip, rexStatus.device || "Rex Speaker", "rex-speaker", item.priority);
          continue;
        }

        if (
          effectiveMode === "on" ||
          (effectiveMode === "auto" && this.isDesktopActiveForAuto(desktop)) ||
          item.priority === "urgent" ||
          item.source === "cli" ||
          item.forceSpeak ||
          item.replay
        ) {
          await this.playClip(clip, this.config.audio.preferDevice, "local", item.priority);
          continue;
        }

        // Away / no live sink: archive as unheard and notify once if configured.
        const unheardClip =
          this.updateClip(clip.id, { status: "unheard", sink: "unheard" }) ?? clip;
        this.emitQueueChanged();
        if (!item.suppressAutoNotify && this.notifier.isConfigured() && !unheardClip.notifiedAt) {
          const clickUrl = this.buildNotifyClickUrl(unheardClip);
          try {
            const res = await this.notifier.notify(unheardClip, { clickUrl });
            if (res.sent) {
              this.updateClip(unheardClip.id, { notifiedAt: new Date().toISOString() });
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
    priority: SpeakPriority = "normal",
  ): Promise<void> {
    this.playingClipId = clip.id;
    this.playingPriority = priority;
    this.playingSink = sink;
    const playingClip = this.store.update(clip.id, { status: "playing", sink }) ?? clip;
    this.emitEvent("clip.playing", { clip: playingClip, sink });
    this.emitQueueChanged();

    const abortController = new AbortController();
    this.currentAbortController = abortController;

    let finishedClip: ClipRecord = playingClip;
    const duckLevel =
      sink === "local" && this.config.audio.duckOtherAudio !== false
        ? (this.config.audio.duckLevel ?? 0.25)
        : undefined;
    try {
      await this.player.play(clip.audioPath!, {
        device,
        ...(duckLevel !== undefined ? { duckLevel } : {}),
        signal: abortController.signal,
      });
      finishedClip = this.store.update(clip.id, { status: "played", sink }) ?? playingClip;
    } catch (err) {
      if (abortController.signal.aborted) {
        finishedClip = this.store.update(clip.id, { status: "played", sink }) ?? playingClip;
      } else {
        finishedClip =
          this.store.update(clip.id, {
            status: "failed",
            sink,
            error: err instanceof Error ? err.message : String(err),
          }) ?? playingClip;
      }
    } finally {
      if (this.playingClipId === clip.id) {
        this.playingClipId = undefined;
        this.playingPriority = undefined;
        this.playingSink = undefined;
      }
      if (this.currentAbortController === abortController) {
        this.currentAbortController = undefined;
      }
      this.emitEvent("clip.finished", { clip: finishedClip, sink });
      this.emitQueueChanged();
    }
  }

  async playCue(req: CueRequest): Promise<CueResponse> {
    if (!isValidCueName(req.cue)) {
      throw new Error(`Invalid cue name: ${String(req.cue)}`);
    }

    const cuePath = resolveCueAudioPath(req.cue, this.config.dataDir);

    if (this.playingClipId !== undefined || this.player.isPlaying()) {
      const response: CueResponse = {
        ok: true,
        cue: req.cue,
        played: false,
        sink: "none",
        reason: "busy",
      };
      this.emitEvent("cue.played", { ...response });
      return response;
    }

    if (this.muted && !req.forcePlay) {
      const response: CueResponse = {
        ok: true,
        cue: req.cue,
        played: false,
        sink: "none",
        reason: "muted",
      };
      this.emitEvent("cue.played", { ...response });
      return response;
    }

    const [rexStatus, desktop] = await Promise.all([
      this.safeGetSpeakerStatus(),
      this.safeGetDesktopPresence(),
    ]);
    const activeRoute = this.computeActiveRoute(rexStatus, desktop);
    this.checkPresenceAndRouteChange(rexStatus, desktop, activeRoute);
    const effectiveMode = this.resolveEffectiveMode(req.blockId, req.cwd);

    let sink: AudioSink = "none";
    let device: string | undefined;
    if (rexStatus.streaming) {
      sink = "rex-speaker";
      device = rexStatus.device || "Rex Speaker";
    } else if (
      req.forcePlay ||
      effectiveMode === "on" ||
      (effectiveMode === "auto" && this.isDesktopActiveForAuto(desktop))
    ) {
      sink = "local";
      device = this.config.audio.preferDevice;
    } else {
      const response: CueResponse = {
        ok: true,
        cue: req.cue,
        played: false,
        sink: "none",
        reason: effectiveMode === "off" ? "mode-off" : "away",
      };
      this.emitEvent("cue.played", { ...response });
      return response;
    }

    try {
      await this.player.play(cuePath, { device });
      const response: CueResponse = {
        ok: true,
        cue: req.cue,
        played: true,
        sink,
      };
      this.emitEvent("cue.played", { ...response });
      return response;
    } catch (err) {
      const response: CueResponse = {
        ok: true,
        cue: req.cue,
        played: false,
        sink: "none",
        reason: err instanceof Error ? err.message : String(err),
      };
      this.emitEvent("cue.played", { ...response });
      return response;
    }
  }

  async briefing(req: BriefingRequest = {}): Promise<BriefingResponse> {
    const status = req.status ?? "unheard";
    const limit =
      typeof req.limit === "number" && Number.isFinite(req.limit) && req.limit > 0
        ? Math.floor(req.limit)
        : 30;
    const projectFilter = req.project?.trim().toLowerCase() || undefined;
    const sinceMs = req.sinceIso ? Date.parse(req.sinceIso) : Number.NaN;

    let matched = this.store.list({ status, agent: req.agent });
    if (projectFilter) {
      matched = matched.filter((clip) => {
        const name = clip.cwd ? basename(clip.cwd.replace(/[\\/]+$/, "")).toLowerCase() : "";
        return name === projectFilter;
      });
    }
    if (Number.isFinite(sinceMs)) {
      matched = matched.filter((clip) => {
        const ts = Date.parse(clip.createdAt);
        return Number.isFinite(ts) && ts >= sinceMs;
      });
    }

    // Store lists newest-first; cap to most recent `limit`, then reverse to oldest-first.
    matched = matched.slice(0, limit).reverse();

    if (matched.length === 0) {
      return {
        ok: true,
        includedClipIds: [],
        markedHeard: 0,
        reason: "no-clips",
      };
    }

    const briefingText = await generateBriefingText(matched, this.config.summarize);
    if (!briefingText.trim()) {
      return {
        ok: true,
        includedClipIds: [],
        markedHeard: 0,
        reason: "no-clips",
      };
    }

    const spoken = await this.speak({
      text: briefingText,
      agent: "briefing",
      kind: "briefing",
      title: "Catchup briefing",
      voice: req.voice,
      autoplay: req.autoplay,
      forceSpeak: req.forceSpeak ?? true,
      source: "http",
    });

    let markedHeard = 0;
    if (req.markHeard !== false) {
      for (const clip of matched) {
        if (clip.status === "unheard") {
          this.updateClip(clip.id, { status: "played" });
          markedHeard += 1;
        }
      }
    }

    return {
      ok: true,
      clip: spoken.clip,
      audioUrl: spoken.audioUrl,
      includedClipIds: matched.map((c) => c.id),
      markedHeard,
    };
  }

  async read(req: ReadRequest): Promise<ReadResponse> {
    if (req.segments && req.segments.length > 0) {
      const normalized = normalizeSpeechSegments(req.segments);
      if (normalized.length === 0) {
        throw new Error("No non-empty speech segments provided");
      }
      const spoken = await this.speak({
        text: req.text?.trim() || normalized.map((s) => s.text).join(" "),
        segments: normalized,
        kind: "read",
        title: req.title,
        voice: req.voice,
        agent: req.agent?.trim() || "reader",
        priority: req.priority ?? "ambient",
        autoplay: req.autoplay,
        forceSpeak: req.forceSpeak,
        sessionId: req.sessionId,
        blockId: req.blockId,
        cwd: req.cwd,
        source: "http",
      });
      return {
        ok: true,
        clip: spoken.clip,
        audioUrl: spoken.audioUrl,
        chunkCount: normalized.length,
      };
    }

    let rawText = req.text;
    if ((!rawText || !rawText.trim()) && req.filePath?.trim()) {
      rawText = await readFile(req.filePath.trim(), "utf8");
    }
    if (!rawText || !rawText.trim()) {
      throw new Error("Missing text, filePath, or segments for read-aloud");
    }

    const projCfg = loadProjectConfig(req.cwd);
    const chunks = await prepareReadAloudChunks(rawText, {
      mode: req.mode,
      title: req.title,
      summarizeConfig: mergeSummarizeConfig(this.config.summarize, projCfg),
    });
    if (chunks.length === 0) {
      throw new Error("No readable text content found");
    }

    const segments: SpeechSegment[] = chunks.map((chunk) => ({
      text: chunk,
      ...(req.voice ? { voice: req.voice } : {}),
      pauseMs: 180,
    }));

    const title = req.title?.trim() || (req.filePath ? basename(req.filePath) : undefined);
    const spoken = await this.speak({
      text: chunks.join(" "),
      rawText,
      segments,
      kind: "read",
      title,
      voice: req.voice,
      agent: req.agent?.trim() || "reader",
      priority: req.priority ?? "ambient",
      autoplay: req.autoplay,
      forceSpeak: req.forceSpeak,
      sessionId: req.sessionId,
      blockId: req.blockId,
      cwd: req.cwd,
      source: "http",
    });

    return {
      ok: true,
      clip: spoken.clip,
      audioUrl: spoken.audioUrl,
      chunkCount: chunks.length,
    };
  }

  async ask(req: AskRequest): Promise<AskResponse> {
    let prompt = this.prompts.create({
      question: req.question,
      choices: req.choices,
      timeoutMs: req.timeoutMs,
      agent: req.agent,
      sessionId: req.sessionId,
      blockId: req.blockId,
      cwd: req.cwd,
    });
    if (!this.ownPrompts) {
      this.emitEvent("prompt.created", { prompt });
    }

    const [rexStatus, desktop] = await Promise.all([
      this.safeGetSpeakerStatus(),
      this.safeGetDesktopPresence(),
    ]);
    const effectiveMode = this.resolveEffectiveMode(req.blockId, req.cwd);
    const willPlayLive =
      !this.muted &&
      (rexStatus.streaming ||
        effectiveMode === "on" ||
        (effectiveMode === "auto" && this.isDesktopActiveForAuto(desktop)) ||
        Boolean(req.forceSpeak));

    let clip: ClipRecord | undefined;
    let audioUrl: string | undefined;

    if (prompt.question.trim()) {
      const spoken = await this.speakInternal(
        {
          text: prompt.question,
          agent: prompt.agent,
          voice: req.voice,
          sessionId: req.sessionId,
          blockId: req.blockId,
          cwd: req.cwd,
          cue: "prompt",
          kind: "prompt",
          title: "Prompt",
          priority: "high",
          autoplay: true,
          forceSpeak: req.forceSpeak,
          source: "http",
        },
        { suppressAutoNotify: true },
      );
      clip = spoken.clip;
      audioUrl = spoken.audioUrl;
      if (clip.id) {
        prompt = this.prompts.attachClip(prompt.id, clip.id) ?? prompt;
      }

      if (!willPlayLive && !this.muted && this.notifier.isConfigured()) {
        const baseUrl = this.config.ntfy.clipBaseUrl?.trim().replace(/\/+$/, "");
        const actions: NtfyAction[] | undefined =
          baseUrl && prompt.choices && prompt.choices.length > 0
            ? prompt.choices.slice(0, 3).map((choice) => ({
                action: "http",
                label: choice,
                url: `${baseUrl}/prompts/${encodeURIComponent(prompt.id)}/respond`,
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ answer: choice, answeredBy: "ntfy" }),
                clear: true,
              }))
            : undefined;
        const clickUrl = this.buildNotifyClickUrl(clip);
        try {
          const notifyRes = await this.notifier.notify(clip, {
            clickUrl,
            actions,
            tags: "question",
            priority: "high",
          });
          if (notifyRes.sent && clip.id) {
            clip = this.updateClip(clip.id, { notifiedAt: new Date().toISOString() }) ?? clip;
          }
        } catch {
          // Best-effort prompt notification.
        }
      }
    }

    if (req.wait === true) {
      const resolved = await this.prompts.waitForResolution(prompt.id, req.timeoutMs);
      if (resolved) {
        prompt = resolved;
      }
    }

    return {
      ok: true,
      prompt,
      ...(clip ? { clip } : {}),
      ...(audioUrl ? { audioUrl } : {}),
    };
  }

  respondPrompt(id: string, answer: string, answeredBy?: string): PromptRespondResult {
    const res = this.prompts.respond(id, answer, answeredBy);
    if (!this.ownPrompts && res.ok) {
      this.emitEvent("prompt.resolved", { prompt: res.prompt });
    }
    return res;
  }

  getPrompt(id: string): PromptRecord | undefined {
    return this.prompts.get(id);
  }

  listPrompts(filter?: PromptListFilter): PromptRecord[] {
    return this.prompts.list(filter);
  }

  cancelPrompt(id: string): PromptRecord | undefined {
    const res = this.prompts.cancel(id);
    if (!this.ownPrompts && res && res.status === "cancelled") {
      this.emitEvent("prompt.resolved", { prompt: res });
    }
    return res;
  }

  async transcribe(
    audio: Buffer,
    opts?: TranscribeOptions & { replyToClipId?: string; blockId?: string; sessionId?: string },
  ): Promise<TranscribeResult & { repliedToBlockId?: string }> {
    if (!this.stt) {
      throw new Error("STT backend is not available on this daemon");
    }
    const result = await this.stt.transcribe(audio, opts);
    let repliedToBlockId = opts?.blockId?.trim() || undefined;
    if (!repliedToBlockId && opts?.replyToClipId?.trim()) {
      const clip = this.store.get(opts.replyToClipId.trim());
      if (clip?.blockId) {
        repliedToBlockId = clip.blockId;
      }
    }
    return {
      ...result,
      ...(repliedToBlockId ? { repliedToBlockId } : {}),
    };
  }

  replay(clipId?: string): ClipRecord | undefined {
    const clip = clipId ? this.store.get(clipId) : this.store.latest();
    if (!clip || !clip.audioPath) return undefined;

    this.updateClip(clip.id, { status: "queued" });
    this.queue.unshift({
      clipId: clip.id,
      source: "cli",
      forceSpeak: true,
      priority: "high",
      replay: true,
    });
    this.emitQueueChanged();
    void this.drainQueue();
    return this.store.get(clip.id) ?? clip;
  }

  stop(): { stopped: boolean; cleared: number } {
    const clearedItems = this.queue.splice(0, this.queue.length);
    for (const item of clearedItems) {
      this.updateClip(item.clipId, { status: "unheard", sink: "unheard" });
    }
    const wasPlaying = this.playingClipId !== undefined || this.player.isPlaying();
    this.currentAbortController?.abort();
    this.player.stop();
    if (clearedItems.length > 0 || wasPlaying) {
      this.emitQueueChanged();
    }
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
    const changed = this.muted !== muted;
    this.muted = muted;
    if (changed) {
      const route: ActiveRouteTarget = this.muted
        ? "silent"
        : this.mode === "off"
          ? "silent"
          : this.mode === "on"
            ? "local"
            : this.lastActiveRoute ?? "silent";
      this.emitRouteChanged(route);
    }
    return this.muted;
  }

  setMode(
    mode: VoiceMode,
    blockId?: string,
  ): { mode: VoiceMode; paneModes: Record<string, VoiceMode> } {
    if (blockId) {
      this.paneModes[blockId] = mode;
    } else {
      const changed = this.mode !== mode;
      this.mode = mode;
      this.config.mode = mode;
      if (changed) {
        const route: ActiveRouteTarget =
          this.muted || this.mode === "off"
            ? "silent"
            : this.mode === "on"
              ? "local"
              : this.lastActiveRoute ?? "silent";
        this.emitRouteChanged(route);
      }
    }
    return { mode: this.mode, paneModes: { ...this.paneModes } };
  }

  clearPaneMode(blockId: string): { mode: VoiceMode; paneModes: Record<string, VoiceMode> } {
    delete this.paneModes[blockId];
    return { mode: this.mode, paneModes: { ...this.paneModes } };
  }

  updateConfig(patch: ConfigUpdatePatch, opts: { persist?: boolean } = {}): RexVoiceConfig {
    let routeMayHaveChanged = false;
    if (patch.mode === "off" || patch.mode === "on" || patch.mode === "auto") {
      if (this.mode !== patch.mode) {
        routeMayHaveChanged = true;
      }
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
      if (a.subagentMode === "suppress" || a.subagentMode === "cue" || a.subagentMode === "speak") {
        this.config.audio.subagentMode = a.subagentMode;
      }
      if (typeof a.subagentCue === "string" && isValidCueName(a.subagentCue)) {
        this.config.audio.subagentCue = a.subagentCue;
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
        routeMayHaveChanged = true;
      }
      if (
        typeof a.desktopIdleThresholdSec === "number" &&
        Number.isFinite(a.desktopIdleThresholdSec) &&
        a.desktopIdleThresholdSec >= 10
      ) {
        this.config.audio.desktopIdleThresholdSec = Math.floor(a.desktopIdleThresholdSec);
      }
      if (typeof a.suppressDuringMicUse === "boolean") {
        this.config.audio.suppressDuringMicUse = a.suppressDuringMicUse;
        routeMayHaveChanged = true;
      }
      if (typeof a.duckOtherAudio === "boolean") {
        this.config.audio.duckOtherAudio = a.duckOtherAudio;
      }
      if (typeof a.duckLevel === "number" && Number.isFinite(a.duckLevel) && a.duckLevel >= 0 && a.duckLevel <= 1) {
        this.config.audio.duckLevel = a.duckLevel;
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

    if (patch.stt && typeof patch.stt === "object") {
      const st = patch.stt;
      if (st.backend === "auto" || st.backend === "local-whisper" || st.backend === "http") {
        this.config.stt.backend = st.backend;
      }
      if (typeof st.idleTimeoutMs === "number" && Number.isFinite(st.idleTimeoutMs) && st.idleTimeoutMs >= 0) {
        this.config.stt.idleTimeoutMs = Math.floor(st.idleTimeoutMs);
      }
      if ("httpUrl" in st) {
        const u = typeof st.httpUrl === "string" ? st.httpUrl.trim() : "";
        this.config.stt.httpUrl = u || undefined;
      }
      if ("httpApiKey" in st) {
        const k = typeof st.httpApiKey === "string" ? st.httpApiKey.trim() : "";
        this.config.stt.httpApiKey = k || undefined;
      }
      if ("httpModel" in st) {
        const m = typeof st.httpModel === "string" ? st.httpModel.trim() : "";
        this.config.stt.httpModel = m || undefined;
      }
      if ("localBin" in st) {
        const b = typeof st.localBin === "string" ? st.localBin.trim() : "";
        this.config.stt.localBin = b || undefined;
      }
      if ("localModel" in st) {
        const lm = typeof st.localModel === "string" ? st.localModel.trim() : "";
        this.config.stt.localModel = lm || undefined;
      }
      if (typeof st.localPort === "number" && Number.isFinite(st.localPort) && st.localPort > 0) {
        this.config.stt.localPort = Math.floor(st.localPort);
      }
      if ("language" in st) {
        const lang = typeof st.language === "string" ? st.language.trim() : "";
        this.config.stt.language = lang || undefined;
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
        routeMayHaveChanged = true;
      }
      if (typeof n.serverUrl === "string" && n.serverUrl.trim()) {
        this.config.ntfy.serverUrl = n.serverUrl.trim();
      }
      if ("topic" in n) {
        const topic = typeof n.topic === "string" ? n.topic.trim() : "";
        this.config.ntfy.topic = topic || undefined;
        routeMayHaveChanged = true;
      }
      if ("token" in n) {
        const tok = typeof n.token === "string" ? n.token.trim() : "";
        this.config.ntfy.token = tok || undefined;
      }
      if ("clipBaseUrl" in n) {
        const base = typeof n.clipBaseUrl === "string" ? n.clipBaseUrl.trim() : "";
        this.config.ntfy.clipBaseUrl = base || undefined;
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

    if (routeMayHaveChanged) {
      const route: ActiveRouteTarget =
        this.muted || this.mode === "off"
          ? "silent"
          : this.mode === "on"
            ? "local"
            : this.lastActiveRoute ?? "silent";
      this.emitRouteChanged(route);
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

      this.updateClip(clip.id, { status: "queued" });
      this.queue.push({
        clipId: clip.id,
        source: clip.source ?? "cli",
        forceSpeak: opts.forceSpeak ?? true,
        priority: clip.priority ?? "normal",
      });
      alreadyQueued.add(clip.id);
      clipIds.push(clip.id);
    }

    if (clipIds.length > 0) {
      this.emitQueueChanged();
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
    const activeRoute = this.computeActiveRoute(rexSpeaker, desktopPresence);
    this.checkPresenceAndRouteChange(rexSpeaker, desktopPresence, activeRoute);

    return {
      ok: !this.isShutdown,
      pid: process.pid,
      uptimeMs: Date.now() - this.startedAt,
      mode: this.mode,
      muted: this.muted,
      paneModes: { ...this.paneModes },
      queueLength: this.queue.length,
      unheardCount,
      pendingPrompts: this.prompts.pendingCount(),
      playingClipId: this.playingClipId,
      tts: this.tts.status(),
      ...(this.stt ? { stt: this.stt.status() } : {}),
      rexSpeaker,
      desktopPresence,
      activeRoute,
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
    if (this.isShutdown) return;

    const playingOnRex = this.playingSink === "rex-speaker";
    const wantCatchup =
      !this.muted &&
      this.config.audio.catchupOnRexReconnect &&
      this.store.list({ status: "unheard", limit: 1 }).length > 0;
    const hasSubscribers = this.eventListeners.size > 0;
    if (!playingOnRex && !wantCatchup && !hasSubscribers) return;

    const [status, desktop] = await Promise.all([
      this.safeGetSpeakerStatus(),
      hasSubscribers ? this.safeGetDesktopPresence() : Promise.resolve(undefined),
    ]);

    const wasStreaming = this.lastRexStreaming;
    this.lastRexStreaming = status.streaming;

    if (desktop) {
      const activeRoute = this.computeActiveRoute(status, desktop);
      this.checkPresenceAndRouteChange(status, desktop, activeRoute);
    }

    if (this.muted) return;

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
    this.prompts.dispose();

    try {
      await this.tts.unload();
    } catch {
      // Best-effort unload on shutdown.
    }

    if (this.stt) {
      try {
        await this.stt.unload();
      } catch {
        // Best-effort STT unload on shutdown.
      }
    }

    this.eventListeners.clear();
    this.notifyIdleWaiters();
  }
}
