export type VoiceMode = "off" | "on" | "auto";

export type ClipStatus = "queued" | "playing" | "played" | "unheard" | "failed";

export type TtsBackendName = "pocket-tts" | "kokoro" | "say" | "http";

export type AudioSink = "rex-speaker" | "local" | "unheard" | "none";

export type SpeakSource = "mcp" | "hook" | "cli" | "http";

export interface ClipRecord {
  id: string;
  createdAt: string;
  agent: string;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
  host: string;
  voice?: string;
  backend?: TtsBackendName;
  text: string;
  rawText?: string;
  durationMs?: number;
  audioPath?: string;
  mimeType: string;
  status: ClipStatus;
  sink?: AudioSink;
  turnKey?: string;
  source?: SpeakSource;
  notifiedAt?: string;
  error?: string;
}

export interface SpeakRequest {
  text: string;
  rawText?: string;
  agent?: string;
  voice?: string;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
  turnKey?: string;
  priority?: "normal" | "high";
  autoplay?: boolean;
  source?: SpeakSource;
  forceSpeak?: boolean;
}

export interface SpeakResponse {
  clip: ClipRecord;
  audioUrl: string;
  deduped?: boolean;
  skipped?: boolean;
  reason?: string;
}

export interface RexSpeakerStatus {
  available: boolean;
  ready: boolean;
  device?: string;
  streaming: boolean;
  clientId?: string;
  playing: boolean;
}

export interface DesktopPresenceStatus {
  available: boolean;
  active: boolean;
  screenLocked: boolean;
  onConsole: boolean;
  lidClosed?: boolean;
  onlineDisplays?: number;
  externalDisplays?: number;
  anyDisplayAwake?: boolean;
  idleSeconds?: number;
  reason:
    | "active"
    | "screen-locked"
    | "off-console"
    | "display-asleep"
    | "lid-closed"
    | "idle"
    | "unsupported";
}

export type ActiveRouteTarget = "rex-speaker" | "local" | "ntfy" | "silent";

export interface TtsWorkerStatus {
  backend: TtsBackendName;
  warm: boolean;
  pid?: number;
  rssBytes?: number;
  lastUsedAt?: string;
  idleTimeoutMs: number;
}

export interface DaemonHealth {
  ok: boolean;
  pid: number;
  uptimeMs: number;
  mode: VoiceMode;
  muted: boolean;
  paneModes: Record<string, VoiceMode>;
  queueLength: number;
  unheardCount: number;
  playingClipId?: string;
  tts: TtsWorkerStatus;
  rexSpeaker: RexSpeakerStatus;
  desktopPresence?: DesktopPresenceStatus;
  activeRoute?: ActiveRouteTarget;
  dataDir: string;
  port: number;
}

export interface TtsConfig {
  backend: TtsBackendName | "auto";
  idleTimeoutMs: number;
  defaultVoice?: string;
  agentVoices: Record<string, string>;
  pocketTtsBin?: string;
  pocketTtsPort?: number;
  kokoroBin?: string;
  kokoroPort?: number;
  kokoroModelDir?: string;
  httpUrl?: string;
  httpApiKey?: string;
  httpModel?: string;
  sayVoice?: string;
  sayRate?: number;
}

export interface NtfyConfig {
  enabled: boolean;
  serverUrl: string;
  topic?: string;
  token?: string;
  priority: "min" | "low" | "default" | "high" | "urgent";
  clipBaseUrl?: string;
}

export interface AudioConfig {
  catchupOnRexReconnect: boolean;
  announceSource: "on-change" | "always" | "never";
  maxClips: number;
  nativePlayerBin?: string;
  preferDevice?: string;
  desktopPresenceInAuto?: boolean;
  desktopIdleThresholdSec?: number;
}

export interface SummarizeConfig {
  maxDirectChars: number;
  maxSpokenChars: number;
  command?: string;
  url?: string;
  model?: string;
  apiKey?: string;
  prompt?: string;
  timeoutMs?: number;
}

export interface RexVoiceConfig {
  host: string;
  port: number;
  socketPath: string;
  dataDir: string;
  mode: VoiceMode;
  tts: TtsConfig;
  ntfy: NtfyConfig;
  audio: AudioConfig;
  summarize: SummarizeConfig;
}

export interface SynthesizeOptions {
  voice?: string;
  outputPath: string;
  signal?: AbortSignal;
}

export interface SynthesizeResult {
  audioPath: string;
  durationMs: number;
  mimeType: string;
  backend: TtsBackendName;
}

export interface TtsAdapter {
  readonly name: TtsBackendName;
  isAvailable(): Promise<boolean>;
  synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult>;
  status(): TtsWorkerStatus;
  unload(): Promise<void>;
}

export interface AudioPlayOptions {
  device?: string;
  signal?: AbortSignal;
}

export interface AudioPlayerAdapter {
  play(audioPath: string, opts?: AudioPlayOptions): Promise<void>;
  stop(): void;
  isPlaying(): boolean;
}

export interface RexProbeAdapter {
  getSpeakerStatus(): Promise<RexSpeakerStatus>;
  isWorkerPane(env?: NodeJS.ProcessEnv): boolean;
  buildSessionDeepLink(sessionId?: string, blockId?: string): string | undefined;
}

export interface DesktopPresenceAdapter {
  getStatus(overrideIdleThresholdSec?: number): Promise<DesktopPresenceStatus>;
}

export interface DiscoveredModelInfo {
  id: string;
  name?: string;
  aliases?: string[];
  ownedBy?: string;
  peer?: string;
  status?: string;
}

export interface ConfigUpdatePatch {
  mode?: VoiceMode;
  audio?: Partial<AudioConfig>;
  tts?: Partial<Omit<TtsConfig, "agentVoices">> & {
    agentVoices?: Record<string, string>;
  };
  summarize?: Partial<SummarizeConfig>;
  ntfy?: Partial<NtfyConfig>;
}

export interface NotifyOptions {
  clickUrl?: string;
}

export interface NotifyResult {
  sent: boolean;
  statusCode?: number;
  error?: string;
}

export interface NotifierAdapter {
  readonly name: string;
  isConfigured(): boolean;
  notify(clip: ClipRecord, opts?: NotifyOptions): Promise<NotifyResult>;
}
