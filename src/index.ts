export * from "./types.js";
export * from "./config.js";
export * from "./project-config.js";
export { ClipStore, type ClipListFilter } from "./store/clip-store.js";
export {
  AudioPlayer,
  fixWavHeader,
  listAudioDevices,
  parseWavDurationMs,
  probeAudioDurationMs,
  resolveNativePlayerBin,
  type AudioDeviceInfo,
  type AudioPlayerOptions,
} from "./audio/player.js";
export {
  CUE_NAMES,
  generateCueWav,
  isValidCueName,
  resolveCueAudioPath,
} from "./audio/cues.js";
export {
  buildWavBuffer,
  concatWavFiles,
  generateSilencePcm,
  parseWavFile,
  type ParsedWav,
  type WavConcatItem,
  type WavConcatResult,
  type WavFormat,
} from "./audio/wav.js";
export {
  RexProbe,
  parseRexSpeakerStatus,
  type CommandRunner,
  type RexProbeOptions,
} from "./audio/rex-probe.js";
export {
  DesktopPresenceProbe,
  UNSUPPORTED_PRESENCE,
  evaluateDesktopPresence,
  parseConsoleUsersPresence,
  parseHidIdleSeconds,
  parseNativePresenceJson,
  type DesktopPresenceProbeOptions,
  type PresenceCommandRunner,
  type RawDesktopSignals,
} from "./audio/presence.js";
export {
  NtfyNotifier,
  formatNtfyActionsHeader,
  formatNtfyTitle,
  type NtfyNotifierOptions,
} from "./notify/ntfy.js";
export { SayTtsAdapter } from "./tts/say.js";
export { HttpTtsAdapter } from "./tts/http.js";
export { PocketTtsAdapter } from "./tts/pocket-tts.js";
export { TtsManager, type TtsManagerOptions } from "./tts/manager.js";
export {
  HttpSttAdapter,
  resolveTranscriptionEndpoint,
  type HttpSttAdapterOptions,
} from "./stt/http.js";
export {
  LocalWhisperSttAdapter,
  type LocalWhisperSttAdapterOptions,
} from "./stt/local-whisper.js";
export { SttManager, type SttManagerOptions } from "./stt/manager.js";
export {
  DEFAULT_ALERT_PROMPT,
  DEFAULT_BRIEF_PROMPT,
  DEFAULT_VOICE_MEMO_PROMPT,
  callSummarizerLlm,
  cleanLlmVoiceOutput,
  collapseAbsolutePaths,
  condenseForSpeech,
  condenseForSpeechDeterministic,
  decodeHtmlEntities,
  extractSpokenBlock,
  needsVoiceRewrite,
  resolveChatCompletionsUrl,
  trimToSentenceBoundary,
  type CallSummarizerOptions,
  type CondenseOptions,
} from "./hooks/condense.js";
export {
  HARNESS_ADAPTERS,
  TranscriptReader,
  adapterForKind,
  decideStopHookAction,
  extractAssistantFromTranscript,
  getEffectiveTurnText,
  isSubagentAllowedEnv,
  isWorkerPaneEnv,
  parseStopHookInput,
  resolveSubagentCue,
  resolveSubagentPolicy,
  runStopHook,
  type HarnessAdapter,
  type IngestAction,
  type ParsedHookTurn,
  type RunStopHookOptions,
  type RunStopHookResult,
  type StopHookClient,
  type StopHookKind,
  type SubagentInfo,
  type SubagentPolicyMode,
  type SubagentPolicyOptions,
  type TurnDecision,
} from "./hooks/stop-hook.js";
export {
  BRIEFING_SYSTEM_PROMPT,
  buildDeterministicBriefing,
  generateBriefingText,
} from "./daemon/briefing.js";
export {
  normalizeSpeechSegments,
  prepareReadAloudChunks,
  type PrepareReadAloudOptions,
} from "./daemon/read-aloud.js";
export {
  escapeXml,
  formatItunesDuration,
  renderPodcastFeedXml,
  type PodcastFeedOptions,
} from "./daemon/feed.js";
export {
  PromptStore,
  type CreatePromptInput,
  type PromptChangeKind,
  type PromptListFilter,
  type PromptRespondResult,
  type PromptStoreOptions,
} from "./daemon/prompts.js";
export { VoiceDaemonEngine, type VoiceDaemonEngineDeps } from "./daemon/engine.js";
export { VoiceHttpServer, type VoiceHttpServerOptions } from "./daemon/server.js";
export { VoiceDaemonClient, type EnsureDaemonOptions } from "./daemon/client.js";
export {
  VoiceMcpServer,
  type McpDaemonClient,
  type McpServerOptions,
} from "./mcp/server.js";
export { createRuntimeAdapters, type RuntimeAdapters } from "./cli/runtime-adapters.js";
export { runVoiceTui, type RunVoiceTuiOptions } from "./cli/tui.js";
