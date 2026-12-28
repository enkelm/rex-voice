export * from "./types.js";
export * from "./config.js";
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
export { NtfyNotifier, formatNtfyTitle, type NtfyNotifierOptions } from "./notify/ntfy.js";
export { SayTtsAdapter } from "./tts/say.js";
export { HttpTtsAdapter } from "./tts/http.js";
export { PocketTtsAdapter } from "./tts/pocket-tts.js";
export { TtsManager, type TtsManagerOptions } from "./tts/manager.js";
export {
  DEFAULT_VOICE_MEMO_PROMPT,
  cleanLlmVoiceOutput,
  condenseForSpeech,
  condenseForSpeechDeterministic,
  extractSpokenBlock,
  needsVoiceRewrite,
  resolveChatCompletionsUrl,
} from "./hooks/condense.js";
export {
  extractAssistantFromTranscript,
  isWorkerPaneEnv,
  parseStopHookInput,
  runStopHook,
  type ParsedHookTurn,
  type RunStopHookOptions,
  type RunStopHookResult,
  type StopHookClient,
  type StopHookKind,
} from "./hooks/stop-hook.js";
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
