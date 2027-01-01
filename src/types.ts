export type VoiceMode = "off" | "on" | "auto";
export type SubagentMode = "suppress" | "cue" | "speak";

export type ClipStatus = "queued" | "playing" | "played" | "unheard" | "failed";

export type TtsBackendName = "pocket-tts" | "kokoro" | "say" | "http";

export type AudioSink = "rex-speaker" | "local" | "unheard" | "none";

export type SpeakSource = "mcp" | "hook" | "cli" | "http";

export type SpeakPriority = "ambient" | "normal" | "high" | "urgent";

export type CondenseMode = "auto" | "always" | "never";

export type SpeakStyle = "memo" | "alert" | "brief" | "verbatim";

export type CueName = "info" | "success" | "warn" | "error" | "prompt" | "done";

export type ClipKind = "speech" | "briefing" | "read" | "prompt";

export interface SpeechSegment {
  text: string;
  voice?: string;
  pauseMs?: number;
  cue?: CueName;
}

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
  kind?: ClipKind;
  title?: string;
  replaceKey?: string;
  priority?: SpeakPriority;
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
  priority?: SpeakPriority;
  autoplay?: boolean;
  source?: SpeakSource;
  forceSpeak?: boolean;
  condense?: CondenseMode;
  style?: SpeakStyle;
  replaceKey?: string;
  ttlMs?: number;
  cue?: CueName;
  segments?: SpeechSegment[];
  kind?: ClipKind;
  title?: string;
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
  micInUse?: boolean;
  reason:
    | "active"
    | "screen-locked"
    | "off-console"
    | "display-asleep"
    | "lid-closed"
    | "idle"
    | "mic-in-use"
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
  pendingPrompts?: number;
  playingClipId?: string;
  tts: TtsWorkerStatus;
  stt?: SttWorkerStatus;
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
  subagentMode?: SubagentMode;
  subagentCue?: CueName;
  maxClips: number;
  nativePlayerBin?: string;
  preferDevice?: string;
  desktopPresenceInAuto?: boolean;
  desktopIdleThresholdSec?: number;
  suppressDuringMicUse?: boolean;
  duckOtherAudio?: boolean;
  duckLevel?: number;
}

export type SttBackendName = "local-whisper" | "http";

export interface SttConfig {
  backend: SttBackendName | "auto";
  idleTimeoutMs: number;
  httpUrl?: string;
  httpApiKey?: string;
  httpModel?: string;
  localBin?: string;
  localModel?: string;
  localPort?: number;
  language?: string;
}

export interface SttWorkerStatus {
  backend: SttBackendName;
  warm: boolean;
  pid?: number;
  rssBytes?: number;
  lastUsedAt?: string;
  idleTimeoutMs: number;
}

export interface TranscribeOptions {
  mimeType?: string;
  filename?: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  text: string;
  language?: string;
  durationMs?: number;
  backend: SttBackendName;
}

export interface SttAdapter {
  readonly name: SttBackendName;
  isAvailable(): Promise<boolean>;
  transcribe(audio: Buffer, opts?: TranscribeOptions): Promise<TranscribeResult>;
  status(): SttWorkerStatus;
  unload(): Promise<void>;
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
  stt: SttConfig;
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
  duckLevel?: number;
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

export interface DesktopPresenceOptions {
  idleThresholdSec?: number;
  suppressDuringMicUse?: boolean;
}

export interface DesktopPresenceAdapter {
  getStatus(overrideIdleThresholdSec?: number | DesktopPresenceOptions): Promise<DesktopPresenceStatus>;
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
  stt?: Partial<SttConfig>;
  summarize?: Partial<SummarizeConfig>;
  ntfy?: Partial<NtfyConfig>;
}

export interface NtfyAction {
  action: "http" | "view";
  label: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  clear?: boolean;
}

export interface NotifyOptions {
  clickUrl?: string;
  actions?: NtfyAction[];
  title?: string;
  tags?: string;
  priority?: NtfyConfig["priority"];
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

export interface CueRequest {
  cue: CueName;
  blockId?: string;
  cwd?: string;
  forcePlay?: boolean;
}

export interface CueResponse {
  ok: boolean;
  cue: CueName;
  played: boolean;
  sink: AudioSink;
  reason?: string;
}

export interface BriefingRequest {
  status?: ClipStatus;
  agent?: string;
  project?: string;
  sinceIso?: string;
  limit?: number;
  markHeard?: boolean;
  voice?: string;
  autoplay?: boolean;
  forceSpeak?: boolean;
}

export interface BriefingResponse {
  ok: boolean;
  clip?: ClipRecord;
  audioUrl?: string;
  includedClipIds: string[];
  markedHeard: number;
  reason?: string;
}

export interface ReadRequest {
  text?: string;
  filePath?: string;
  title?: string;
  mode?: "full" | "summary";
  voice?: string;
  agent?: string;
  segments?: SpeechSegment[];
  autoplay?: boolean;
  forceSpeak?: boolean;
  priority?: SpeakPriority;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
}

export interface ReadResponse {
  ok: boolean;
  clip: ClipRecord;
  audioUrl: string;
  chunkCount: number;
}

export type PromptStatus = "pending" | "answered" | "timed_out" | "cancelled";

export interface PromptRecord {
  id: string;
  createdAt: string;
  expiresAt: string;
  question: string;
  choices?: string[];
  agent: string;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
  clipId?: string;
  status: PromptStatus;
  answer?: string;
  answeredBy?: string;
  answeredAt?: string;
}

export interface AskRequest {
  question: string;
  choices?: string[];
  timeoutMs?: number;
  wait?: boolean;
  agent?: string;
  voice?: string;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
  forceSpeak?: boolean;
}

export interface AskResponse {
  ok: boolean;
  prompt: PromptRecord;
  clip?: ClipRecord;
  audioUrl?: string;
}

export interface PresenceSnapshot {
  rexSpeaker: RexSpeakerStatus;
  desktopPresence: DesktopPresenceStatus;
  activeRoute: ActiveRouteTarget;
  mode: VoiceMode;
  muted: boolean;
}

export type VoiceEventType =
  | "snapshot"
  | "clip.created"
  | "clip.playing"
  | "clip.finished"
  | "clip.updated"
  | "queue.changed"
  | "route.changed"
  | "presence.changed"
  | "prompt.created"
  | "prompt.resolved"
  | "cue.played";

export interface VoiceEvent {
  type: VoiceEventType;
  timestamp: string;
  data: Record<string, unknown>;
}
