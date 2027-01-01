import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isValidCueName } from "./audio/cues.js";
import type {
  CueName,
  RexVoiceConfig,
  SttBackendName,
  SubagentMode,
  TtsBackendName,
  VoiceMode,
} from "./types.js";

export function defaultDataDir(): string {
  const override = process.env.REX_VOICE_DATA_DIR?.trim();
  if (override) return override;
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return join(xdg || join(homedir(), ".local", "share"), "rex-voice");
}

export function defaultConfigPath(): string {
  const override = process.env.REX_VOICE_CONFIG?.trim();
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg || join(homedir(), ".config"), "rex-voice", "config.json");
}

export function defaultConfig(dataDir = defaultDataDir()): RexVoiceConfig {
  return {
    host: process.env.REX_VOICE_HOST?.trim() || "127.0.0.1",
    port: Number(process.env.REX_VOICE_PORT || 47821),
    socketPath: process.env.REX_VOICE_SOCKET?.trim() || join(dataDir, "rex-voice.sock"),
    dataDir,
    mode: parseMode(process.env.REX_VOICE_MODE) ?? "auto",
    tts: {
      backend: (process.env.REX_VOICE_TTS_BACKEND?.trim() as TtsBackendName | "auto") || "auto",
      idleTimeoutMs: Number(process.env.REX_VOICE_IDLE_TIMEOUT_MS || 180_000),
      defaultVoice: process.env.REX_VOICE_DEFAULT_VOICE?.trim() || undefined,
      agentVoices: {
        claude: "alba",
        codex: "marius",
        pi: "fantine",
        agy: "cosette",
      },
      pocketTtsBin: process.env.REX_VOICE_POCKET_TTS_BIN?.trim() || undefined,
      pocketTtsPort: Number(process.env.REX_VOICE_POCKET_TTS_PORT || 47822),
      kokoroBin: process.env.REX_VOICE_KOKORO_BIN?.trim() || undefined,
      kokoroPort: Number(process.env.REX_VOICE_KOKORO_PORT || 47823),
      httpUrl: process.env.REX_VOICE_TTS_HTTP_URL?.trim() || undefined,
      httpApiKey: process.env.REX_VOICE_TTS_HTTP_API_KEY?.trim() || undefined,
      httpModel: process.env.REX_VOICE_TTS_HTTP_MODEL?.trim() || "kokoro",
      sayVoice: process.env.REX_VOICE_SAY_VOICE?.trim() || undefined,
      sayRate: process.env.REX_VOICE_SAY_RATE ? Number(process.env.REX_VOICE_SAY_RATE) : undefined,
    },
    stt: {
      backend: (process.env.REX_VOICE_STT_BACKEND?.trim() as SttBackendName | "auto") || "auto",
      idleTimeoutMs: Number(process.env.REX_VOICE_STT_IDLE_TIMEOUT_MS || 180_000),
      httpUrl: process.env.REX_VOICE_STT_HTTP_URL?.trim() || undefined,
      httpApiKey: process.env.REX_VOICE_STT_HTTP_API_KEY?.trim() || undefined,
      httpModel: process.env.REX_VOICE_STT_HTTP_MODEL?.trim() || "whisper-1",
      localBin: process.env.REX_VOICE_STT_LOCAL_BIN?.trim() || undefined,
      localModel: process.env.REX_VOICE_STT_LOCAL_MODEL?.trim() || undefined,
      localPort: Number(process.env.REX_VOICE_STT_LOCAL_PORT || 47824),
      language: process.env.REX_VOICE_STT_LANGUAGE?.trim() || undefined,
    },
    ntfy: {
      enabled: Boolean(process.env.REX_VOICE_NTFY_TOPIC?.trim()),
      serverUrl: process.env.REX_VOICE_NTFY_SERVER?.trim() || "https://ntfy.sh",
      topic: process.env.REX_VOICE_NTFY_TOPIC?.trim() || undefined,
      token: process.env.REX_VOICE_NTFY_TOKEN?.trim() || undefined,
      priority: "high",
      clipBaseUrl: process.env.REX_VOICE_CLIP_BASE_URL?.trim() || undefined,
    },
    audio: {
      catchupOnRexReconnect: false,
      announceSource: "on-change",
      subagentMode: parseSubagentMode(process.env.REX_VOICE_SUBAGENT_MODE) ?? "suppress",
      subagentCue: parseSubagentCue(process.env.REX_VOICE_SUBAGENT_CUE) ?? "done",
      maxClips: 500,
      desktopPresenceInAuto: process.env.REX_VOICE_DESKTOP_PRESENCE !== "0",
      desktopIdleThresholdSec: Number(process.env.REX_VOICE_DESKTOP_IDLE_SEC || 300),
      suppressDuringMicUse: process.env.REX_VOICE_SUPPRESS_DURING_MIC !== "0",
      duckOtherAudio: process.env.REX_VOICE_DUCK_OTHER_AUDIO !== "0",
      duckLevel: parseDuckLevel(process.env.REX_VOICE_DUCK_LEVEL, 0.25),
    },
    summarize: {
      maxDirectChars: 320,
      maxSpokenChars: 420,
      command: process.env.REX_VOICE_SUMMARIZE_CMD?.trim() || undefined,
      url: process.env.REX_VOICE_SUMMARIZE_URL?.trim() || undefined,
      model: process.env.REX_VOICE_SUMMARIZE_MODEL?.trim() || undefined,
      apiKey: process.env.REX_VOICE_SUMMARIZE_API_KEY?.trim() || undefined,
      prompt: process.env.REX_VOICE_SUMMARIZE_PROMPT?.trim() || undefined,
      timeoutMs: process.env.REX_VOICE_SUMMARIZE_TIMEOUT_MS
        ? Number(process.env.REX_VOICE_SUMMARIZE_TIMEOUT_MS)
        : undefined,
    },
  };
}

function parseMode(value?: string): VoiceMode | undefined {
  if (value === "off" || value === "on" || value === "auto") return value;
  return undefined;
}

function parseSubagentMode(value?: string): SubagentMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "suppress" || normalized === "cue" || normalized === "speak") {
    return normalized;
  }
  return undefined;
}

function parseSubagentCue(value?: string): CueName | undefined {
  const normalized = value?.trim().toLowerCase();
  if (normalized && isValidCueName(normalized)) {
    return normalized;
  }
  return undefined;
}

function parseDuckLevel(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number.parseFloat(value.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return fallback;
  return parsed;
}

export function loadConfig(configPath = defaultConfigPath()): RexVoiceConfig {
  const base = defaultConfig();
  if (!existsSync(configPath)) return base;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<RexVoiceConfig>;
    const mergedDataDir = raw.dataDir || base.dataDir;
    return {
      ...base,
      ...raw,
      dataDir: mergedDataDir,
      socketPath: raw.socketPath || join(mergedDataDir, "rex-voice.sock"),
      tts: {
        ...base.tts,
        ...(raw.tts ?? {}),
        agentVoices: {
          ...base.tts.agentVoices,
          ...(raw.tts?.agentVoices ?? {}),
        },
      },
      stt: {
        ...base.stt,
        ...(raw.stt ?? {}),
      },
      ntfy: {
        ...base.ntfy,
        ...(raw.ntfy ?? {}),
      },
      audio: {
        ...base.audio,
        ...(raw.audio ?? {}),
        subagentMode:
          parseSubagentMode(process.env.REX_VOICE_SUBAGENT_MODE) ??
          parseSubagentMode(raw.audio?.subagentMode) ??
          base.audio.subagentMode,
        subagentCue:
          parseSubagentCue(process.env.REX_VOICE_SUBAGENT_CUE) ??
          parseSubagentCue(raw.audio?.subagentCue) ??
          base.audio.subagentCue,
      },
      summarize: {
        ...base.summarize,
        ...(raw.summarize ?? {}),
      },
    };
  } catch {
    return base;
  }
}

export function saveConfig(config: RexVoiceConfig, configPath = defaultConfigPath()): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}
