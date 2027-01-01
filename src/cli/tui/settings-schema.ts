import type {
  ConfigUpdatePatch,
  CueName,
  SttBackendName,
  SubagentMode,
  TtsBackendName,
  VoiceMode,
} from "../../types.js";
import type {
  PickerOption,
  SettingPreviewAction,
  SettingsCategoryId,
  SettingsContext,
} from "./types.js";

export type SettingControlType = "toggle" | "segmented" | "slider" | "picker" | "text";

export interface SettingCategoryDef {
  id: SettingsCategoryId;
  label: string;
  shortLabel: string;
  description: string;
}

export const SETTINGS_CATEGORIES: readonly SettingCategoryDef[] = [
  {
    id: "routing",
    label: "Routing",
    shortLabel: "Routing",
    description: "Where voice clips play, desktop presence detection, audio ducking, and subagents.",
  },
  {
    id: "tts",
    label: "Voices & TTS",
    shortLabel: "Voices",
    description: "Speech synthesis engine, idle memory unload, and per-agent voice assignments.",
  },
  {
    id: "stt",
    label: "Speech-to-Text",
    shortLabel: "STT",
    description: "Voice memo and reply transcription backend, endpoint, and language.",
  },
  {
    id: "summarizer",
    label: "Summarizer",
    shortLabel: "Summary",
    description: "Optional LLM summarizer that rewrites verbose agent output into crisp voice memos.",
  },
  {
    id: "ntfy",
    label: "Alerts (ntfy)",
    shortLabel: "ntfy",
    description: "Mobile push alerts with replay links when you are away from your desk.",
  },
];

export interface SegmentOption {
  value: string;
  label: string;
}

export interface SliderStop {
  value: number;
  label: string;
}

export interface SettingPatchResult {
  patch: ConfigUpdatePatch;
  notice: string;
  refreshResources?: boolean;
}

export interface SettingItemDef {
  id: string;
  category: SettingsCategoryId;
  label: string;
  controlType: SettingControlType;
  description: string;
  isDimmed?: (ctx: SettingsContext) => boolean;
  inactiveReason?: (ctx: SettingsContext) => string | null;
  contextNote?: (ctx: SettingsContext) => string | null;
  previewAction?: (ctx: SettingsContext) => SettingPreviewAction | null;

  // Toggle
  getBool?: (ctx: SettingsContext) => boolean;
  buildTogglePatch?: (next: boolean, ctx: SettingsContext) => SettingPatchResult;

  // Segmented
  segments?: readonly SegmentOption[];
  getSegmentValue?: (ctx: SettingsContext) => string;
  buildSegmentPatch?: (next: string, ctx: SettingsContext) => SettingPatchResult;

  // Slider
  stops?: readonly SliderStop[];
  getSliderValue?: (ctx: SettingsContext) => number;
  buildSliderPatch?: (next: number, ctx: SettingsContext) => SettingPatchResult;

  // Picker
  getPickerOptions?: (ctx: SettingsContext) => PickerOption[];
  getPickerValue?: (ctx: SettingsContext) => string;
  formatPickerValue?: (ctx: SettingsContext) => string;
  buildPickerPatch?: (next: string, ctx: SettingsContext) => SettingPatchResult;
  pickerPreviewKind?: "voice" | "cue";
  pickerPreviewAgent?: string;

  // Text
  getTextValue?: (ctx: SettingsContext) => string;
  emptyDisplay?: string;
  placeholder?: string;
  validateText?: (value: string) => string | null;
  buildTextPatch?: (next: string, ctx: SettingsContext) => SettingPatchResult;
}

const MODE_SEGMENTS: readonly SegmentOption[] = [
  { value: "auto", label: "auto" },
  { value: "on", label: "on" },
  { value: "off", label: "off" },
];

const ANNOUNCE_SEGMENTS: readonly SegmentOption[] = [
  { value: "on-change", label: "on-change" },
  { value: "always", label: "always" },
  { value: "never", label: "never" },
];

const SUBAGENT_SEGMENTS: readonly SegmentOption[] = [
  { value: "suppress", label: "suppress" },
  { value: "cue", label: "cue" },
  { value: "speak", label: "speak" },
];

const TTS_BACKEND_SEGMENTS: readonly SegmentOption[] = [
  { value: "auto", label: "auto" },
  { value: "pocket-tts", label: "pocket-tts" },
  { value: "http", label: "http" },
  { value: "say", label: "say" },
];

const STT_BACKEND_SEGMENTS: readonly SegmentOption[] = [
  { value: "auto", label: "auto" },
  { value: "local-whisper", label: "local-whisper" },
  { value: "http", label: "http" },
];

const IDLE_STOPS: readonly SliderStop[] = [
  { value: 120, label: "2m" },
  { value: 300, label: "5m" },
  { value: 600, label: "10m" },
  { value: 900, label: "15m" },
  { value: 1800, label: "30m" },
];

const DUCK_LEVEL_STOPS: readonly SliderStop[] = [
  { value: 0, label: "0% (mute)" },
  { value: 0.1, label: "10%" },
  { value: 0.15, label: "15%" },
  { value: 0.25, label: "25%" },
  { value: 0.35, label: "35%" },
  { value: 0.5, label: "50%" },
];

const TTS_IDLE_STOPS: readonly SliderStop[] = [
  { value: 60_000, label: "1m" },
  { value: 180_000, label: "3m" },
  { value: 300_000, label: "5m" },
  { value: 600_000, label: "10m" },
  { value: 0, label: "Never" },
];

const SUMMARIZE_TIMEOUT_STOPS: readonly SliderStop[] = [
  { value: 4000, label: "4s" },
  { value: 8000, label: "8s" },
  { value: 12000, label: "12s" },
  { value: 20000, label: "20s" },
];

const CUE_DESCRIPTIONS: Record<CueName, string> = {
  done: "Soft completion chime",
  info: "Neutral information ping",
  success: "Upward confirmation tone",
  warn: "Attention double-tone",
  error: "Low error buzz",
  prompt: "Question awaiting reply",
};

const SUBAGENT_CUES: readonly CueName[] = ["done", "info", "success", "warn", "error", "prompt"];
const DEFAULT_AGENT_ORDER = ["agy", "claude", "codex", "pi"] as const;

export function validateOptionalHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "URL must start with http:// or https://";
    }
    return null;
  } catch {
    return "Enter a valid URL (e.g. http://127.0.0.1:8000/v1)";
  }
}

export function validateRequiredHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "URL cannot be empty";
  return validateOptionalHttpUrl(trimmed);
}

function getEffectiveMode(ctx: SettingsContext): VoiceMode {
  return ctx.health?.mode ?? ctx.config?.mode ?? "auto";
}

function isDesktopPresenceActive(ctx: SettingsContext): boolean {
  return getEffectiveMode(ctx) === "auto" && ctx.config?.audio.desktopPresenceInAuto !== false;
}

function formatPresenceLiveNote(ctx: SettingsContext): string | null {
  const p = ctx.health?.desktopPresence;
  if (!p) return null;
  if (!p.available) return "Desktop presence probe unavailable on this host.";
  const parts: string[] = [p.active ? "Desktop: active" : `Desktop: ${p.reason}`];
  if (typeof p.idleSeconds === "number") parts.push(`idle ${p.idleSeconds}s`);
  if (p.micInUse) parts.push("mic in use");
  return parts.join(" · ");
}

function orderedAgents(ctx: SettingsContext): string[] {
  const voices = ctx.config?.tts.agentVoices ?? {
    agy: "cosette",
    claude: "alba",
    codex: "marius",
    pi: "fantine",
  };
  const keys = Object.keys(voices);
  const preferred: string[] = [];
  for (const name of DEFAULT_AGENT_ORDER) {
    if (keys.includes(name)) preferred.push(name);
  }
  const rest = keys.filter((k) => !preferred.includes(k)).sort();
  return [...preferred, ...rest];
}

export function findClosestStopIndex(stops: readonly SliderStop[], current: number): number {
  if (stops.length === 0) return 0;
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i]!;
    if (stop.value === current) return i;
    const dist = Math.abs(stop.value - current);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function getSettingsForCategory(
  category: SettingsCategoryId,
  ctx: SettingsContext,
): SettingItemDef[] {
  switch (category) {
    case "routing":
      return [
        {
          id: "mode",
          category: "routing",
          label: "Global Mode",
          controlType: "segmented",
          segments: MODE_SEGMENTS,
          description:
            "Controls where clips play: auto routes to Rex Speaker, local desk, or ntfy; on always plays locally; off archives silently.",
          contextNote: (c) =>
            c.health ? `Active route: ${c.health.activeRoute ?? "unknown"}` : "Daemon offline",
          getSegmentValue: (c) => getEffectiveMode(c),
          buildSegmentPatch: (next) => ({
            patch: { mode: next as VoiceMode },
            notice: `Global mode → ${next}`,
          }),
        },
        {
          id: "desktopPresenceInAuto",
          category: "routing",
          label: "Auto Desktop Presence",
          controlType: "toggle",
          description:
            "When Global Mode is auto and you are active at your Mac, play voice clips locally instead of pushing to ntfy.",
          isDimmed: (c) => getEffectiveMode(c) !== "auto",
          inactiveReason: (c) =>
            getEffectiveMode(c) !== "auto"
              ? `Only applies in auto mode (currently ${getEffectiveMode(c)}).`
              : null,
          contextNote: formatPresenceLiveNote,
          getBool: (c) => c.config?.audio.desktopPresenceInAuto !== false,
          buildTogglePatch: (next) => ({
            patch: { audio: { desktopPresenceInAuto: next } },
            notice: `Auto desktop presence → ${next ? "ON" : "OFF"}`,
          }),
        },
        {
          id: "desktopIdleThresholdSec",
          category: "routing",
          label: "Desktop Idle Threshold",
          controlType: "slider",
          stops: IDLE_STOPS,
          description:
            "Inactivity duration before macOS treats you as away from your desk and routes auto clips to ntfy or silent.",
          isDimmed: (c) => !isDesktopPresenceActive(c),
          inactiveReason: (c) => {
            if (getEffectiveMode(c) !== "auto") {
              return `Requires Global Mode = auto (currently ${getEffectiveMode(c)}).`;
            }
            if (c.config?.audio.desktopPresenceInAuto === false) {
              return "Enable Auto Desktop Presence to use idle detection.";
            }
            return null;
          },
          contextNote: formatPresenceLiveNote,
          getSliderValue: (c) => c.config?.audio.desktopIdleThresholdSec ?? 300,
          buildSliderPatch: (next) => ({
            patch: { audio: { desktopIdleThresholdSec: next } },
            notice: `Desktop idle threshold → ${Math.round(next / 60)}m`,
          }),
        },
        {
          id: "suppressDuringMicUse",
          category: "routing",
          label: "Suppress During Mic Use",
          controlType: "toggle",
          description:
            "Pause local desktop speech while your microphone is active (calls, huddles, voice dictation).",
          isDimmed: (c) => !isDesktopPresenceActive(c),
          inactiveReason: (c) => {
            if (getEffectiveMode(c) !== "auto") {
              return `Only applies in auto mode (currently ${getEffectiveMode(c)}).`;
            }
            if (c.config?.audio.desktopPresenceInAuto === false) {
              return "Enable Auto Desktop Presence to detect microphone use.";
            }
            return null;
          },
          contextNote: (c) =>
            c.health?.desktopPresence?.micInUse ? "Microphone is currently active." : null,
          getBool: (c) => c.config?.audio.suppressDuringMicUse !== false,
          buildTogglePatch: (next) => ({
            patch: { audio: { suppressDuringMicUse: next } },
            notice: `Suppress during mic use → ${next ? "ON" : "OFF"}`,
          }),
        },
        {
          id: "duckOtherAudio",
          category: "routing",
          label: "Duck Other Audio",
          controlType: "toggle",
          description:
            "Temporarily lower music or browser audio on macOS while a voice clip is speaking.",
          getBool: (c) => c.config?.audio.duckOtherAudio !== false,
          buildTogglePatch: (next) => ({
            patch: { audio: { duckOtherAudio: next } },
            notice: `Duck other audio → ${next ? "ON" : "OFF"}`,
          }),
        },
        {
          id: "duckLevel",
          category: "routing",
          label: "Duck Level",
          controlType: "slider",
          stops: DUCK_LEVEL_STOPS,
          description:
            "Target volume for other macOS audio apps while rex-voice speaks (0% fully mutes background apps).",
          isDimmed: (c) => c.config?.audio.duckOtherAudio === false,
          inactiveReason: (c) =>
            c.config?.audio.duckOtherAudio === false
              ? "Enable Duck Other Audio above to adjust ducking volume."
              : null,
          getSliderValue: (c) => c.config?.audio.duckLevel ?? 0.25,
          buildSliderPatch: (next) => ({
            patch: { audio: { duckLevel: next } },
            notice: `Duck level → ${next === 0 ? "0% (mute)" : `${Math.round(next * 100)}%`}`,
          }),
        },
        {
          id: "preferDevice",
          category: "routing",
          label: "Local Output Device",
          controlType: "picker",
          description:
            "CoreAudio device used for local desktop playback. Leave on System Default to follow macOS sound output.",
          contextNote: (c) =>
            c.devices.length > 0
              ? `${c.devices.length} output device${c.devices.length === 1 ? "" : "s"} detected (R to rescan)`
              : "No devices scanned yet (press R to refresh)",
          getPickerValue: (c) => c.config?.audio.preferDevice || "",
          formatPickerValue: (c) => c.config?.audio.preferDevice || "System Default",
          getPickerOptions: (c) => {
            const opts: PickerOption[] = [
              {
                value: "",
                label: "System Default",
                detail: "Follow active macOS output",
              },
            ];
            const seen = new Set<string>([""]);
            for (const dev of c.devices) {
              if (!dev.name || seen.has(dev.name)) continue;
              seen.add(dev.name);
              opts.push({
                value: dev.name,
                label: dev.name,
                badge: dev.isDefault ? "default" : undefined,
              });
            }
            const cur = c.config?.audio.preferDevice?.trim() || "";
            if (cur && !seen.has(cur)) {
              opts.push({ value: cur, label: cur, detail: "Saved (currently disconnected)" });
            }
            return opts;
          },
          buildPickerPatch: (next) => ({
            patch: { audio: { preferDevice: next } },
            notice: `Output device → ${next || "System Default"}`,
          }),
        },
        {
          id: "announceSource",
          category: "routing",
          label: "Announce Agent/Project",
          controlType: "segmented",
          segments: ANNOUNCE_SEGMENTS,
          description:
            "Prefix spoken clips with the agent or project name when switching between active sessions.",
          getSegmentValue: (c) => c.config?.audio.announceSource ?? "on-change",
          buildSegmentPatch: (next) => ({
            patch: { audio: { announceSource: next as "on-change" | "always" | "never" } },
            notice: `Announce source → ${next}`,
          }),
        },
        {
          id: "subagentMode",
          category: "routing",
          label: "Subagent Replies",
          controlType: "segmented",
          segments: SUBAGENT_SEGMENTS,
          description:
            "How background subagent completions are handled: suppress silently, chime a short cue, or speak full reply.",
          getSegmentValue: (c) => c.config?.audio.subagentMode ?? "suppress",
          buildSegmentPatch: (next) => ({
            patch: { audio: { subagentMode: next as SubagentMode } },
            notice: `Subagent replies → ${next}`,
          }),
        },
        {
          id: "subagentCue",
          category: "routing",
          label: "Subagent Cue Earcon",
          controlType: "picker",
          pickerPreviewKind: "cue",
          description:
            "Short procedural chime played when a background subagent finishes. Press T to preview the selected chime.",
          isDimmed: (c) => (c.config?.audio.subagentMode ?? "suppress") !== "cue",
          inactiveReason: (c) =>
            (c.config?.audio.subagentMode ?? "suppress") !== "cue"
              ? `Only played when Subagent Replies is set to cue (currently ${c.config?.audio.subagentMode ?? "suppress"}).`
              : null,
          previewAction: (c) => ({
            kind: "cue",
            cue: c.config?.audio.subagentCue ?? "done",
          }),
          getPickerValue: (c) => c.config?.audio.subagentCue ?? "done",
          formatPickerValue: (c) => c.config?.audio.subagentCue ?? "done",
          getPickerOptions: () =>
            SUBAGENT_CUES.map((cue) => ({
              value: cue,
              label: cue,
              detail: CUE_DESCRIPTIONS[cue],
            })),
          buildPickerPatch: (next) => ({
            patch: { audio: { subagentCue: next as CueName } },
            notice: `Subagent cue → ${next}`,
          }),
        },
      ];

    case "tts": {
      const items: SettingItemDef[] = [
        {
          id: "ttsBackend",
          category: "tts",
          label: "TTS Engine",
          controlType: "segmented",
          segments: TTS_BACKEND_SEGMENTS,
          description:
            "Synthesis backend: auto prefers local pocket-tts with fallback, http uses OpenAI-compatible TTS, say uses macOS speech.",
          contextNote: (c) =>
            c.health
              ? `Active engine: ${c.health.tts.backend} (${c.health.tts.warm ? "warm" : "cold"})`
              : null,
          getSegmentValue: (c) => c.config?.tts.backend ?? "auto",
          buildSegmentPatch: (next) => ({
            patch: { tts: { backend: next as TtsBackendName | "auto" } },
            notice: `TTS engine → ${next}`,
          }),
        },
        {
          id: "ttsIdleTimeoutMs",
          category: "tts",
          label: "TTS Idle Unload",
          controlType: "slider",
          stops: TTS_IDLE_STOPS,
          description:
            "Automatically stop the warm local TTS worker after inactivity to reclaim memory. Never keeps it warm permanently.",
          contextNote: (c) => {
            if (!c.health) return null;
            const rss =
              c.health.tts.warm && c.health.tts.rssBytes
                ? `${Math.round(c.health.tts.rssBytes / (1024 * 1024))} MB RAM`
                : "worker currently unloaded";
            return `TTS worker: ${rss}`;
          },
          getSliderValue: (c) => c.config?.tts.idleTimeoutMs ?? 180_000,
          buildSliderPatch: (next) => ({
            patch: { tts: { idleTimeoutMs: next } },
            notice: `TTS idle unload → ${next === 0 ? "Never" : `${Math.round(next / 60_000)}m`}`,
          }),
        },
      ];

      for (const agent of orderedAgents(ctx)) {
        items.push({
          id: `voice:${agent}`,
          category: "tts",
          label: `Voice — ${agent}`,
          controlType: "picker",
          pickerPreviewKind: "voice",
          pickerPreviewAgent: agent,
          description: `Voice assigned to the "${agent}" coding agent so you can recognize who is speaking immediately. Press T to audition.`,
          previewAction: (c) => ({
            kind: "voice",
            agent,
            voice: c.config?.tts.agentVoices[agent] ?? "alba",
          }),
          getPickerValue: (c) => c.config?.tts.agentVoices[agent] ?? "alba",
          formatPickerValue: (c) => c.config?.tts.agentVoices[agent] ?? "alba",
          getPickerOptions: (c) => {
            const cur = c.config?.tts.agentVoices[agent] ?? "alba";
            const names = [...c.pocketVoices];
            if (cur && !names.includes(cur)) names.push(cur);
            return names.map((v) => ({
              value: v,
              label: v,
              detail: v === cur ? `Current ${agent} voice` : "Pocket TTS voice",
            }));
          },
          buildPickerPatch: (next) => ({
            patch: { tts: { agentVoices: { [agent]: next } } },
            notice: `${agent} voice → ${next}`,
          }),
        });
      }

      return items;
    }

    case "stt":
      return [
        {
          id: "sttBackend",
          category: "stt",
          label: "STT Backend",
          controlType: "segmented",
          segments: STT_BACKEND_SEGMENTS,
          description:
            "Speech-to-text engine for voice replies and transcription: auto prefers local Whisper, http posts to an OpenAI-compatible server.",
          contextNote: (c) =>
            c.health?.stt
              ? `Active STT: ${c.health.stt.backend} (${c.health.stt.warm ? "warm" : "cold"})`
              : null,
          getSegmentValue: (c) => c.config?.stt.backend ?? "auto",
          buildSegmentPatch: (next) => ({
            patch: { stt: { backend: next as SttBackendName | "auto" } },
            notice: `STT backend → ${next}`,
          }),
        },
        {
          id: "sttHttpUrl",
          category: "stt",
          label: "STT HTTP URL",
          controlType: "text",
          description:
            "OpenAI-compatible /v1/audio/transcriptions base URL used when STT Backend is http or auto fallback.",
          emptyDisplay: "(not configured)",
          placeholder: "http://127.0.0.1:8000/v1",
          isDimmed: (c) => (c.config?.stt.backend ?? "auto") === "local-whisper",
          inactiveReason: (c) =>
            (c.config?.stt.backend ?? "auto") === "local-whisper"
              ? "Ignored while STT Backend is set to local-whisper."
              : null,
          validateText: validateOptionalHttpUrl,
          getTextValue: (c) => c.config?.stt.httpUrl || "",
          buildTextPatch: (next) => ({
            patch: { stt: { httpUrl: next.trim() } },
            notice: next.trim() ? "Updated STT HTTP URL" : "Cleared STT HTTP URL",
          }),
        },
        {
          id: "sttHttpModel",
          category: "stt",
          label: "STT HTTP Model",
          controlType: "text",
          description:
            "Model identifier passed to the remote STT HTTP endpoint (defaults to whisper-1 when left blank).",
          emptyDisplay: "whisper-1",
          placeholder: "whisper-1",
          isDimmed: (c) => (c.config?.stt.backend ?? "auto") === "local-whisper",
          inactiveReason: (c) =>
            (c.config?.stt.backend ?? "auto") === "local-whisper"
              ? "Ignored while STT Backend is set to local-whisper."
              : null,
          getTextValue: (c) => c.config?.stt.httpModel || "",
          buildTextPatch: (next) => ({
            patch: { stt: { httpModel: next.trim() || "whisper-1" } },
            notice: `STT HTTP model → ${next.trim() || "whisper-1"}`,
          }),
        },
        {
          id: "sttLanguage",
          category: "stt",
          label: "STT Language",
          controlType: "text",
          description:
            "Optional ISO-639-1 language hint (e.g. en, de, es). Leave empty for automatic language detection.",
          emptyDisplay: "Auto-detect",
          placeholder: "en (leave blank for auto)",
          validateText: (val) => {
            const t = val.trim();
            if (!t) return null;
            if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,4})?$/.test(t)) {
              return "Use an ISO language code like en, fr, de (or leave empty)";
            }
            return null;
          },
          getTextValue: (c) => c.config?.stt.language || "",
          buildTextPatch: (next) => ({
            patch: { stt: { language: next.trim() } },
            notice: next.trim() ? `STT language → ${next.trim()}` : "STT language → Auto-detect",
          }),
        },
      ];

    case "summarizer":
      return [
        {
          id: "summarizeModel",
          category: "summarizer",
          label: "Summarizer Model",
          controlType: "picker",
          description:
            "LLM model that turns long agent output into concise spoken voice memos. Set to Off to use fast local regex cleanup.",
          contextNote: (c) =>
            c.models.length > 0
              ? `${c.models.length} model${c.models.length === 1 ? "" : "s"} discovered from ${c.config?.summarize.url || "endpoint"}`
              : `No models loaded from ${c.config?.summarize.url || "http://127.0.0.1:8000/v1"} (press R to scan)`,
          getPickerValue: (c) => c.config?.summarize.model?.trim() || "",
          formatPickerValue: (c) => {
            const m = c.config?.summarize.model?.trim();
            if (!m) return "Off (regex)";
            const found = c.models.find((x) => x.id === m || x.aliases?.includes(m));
            return found?.name ? `${m} (${found.name})` : m;
          },
          getPickerOptions: (c) => {
            const opts: PickerOption[] = [
              {
                value: "",
                label: "Off (regex)",
                detail: "Fast deterministic text cleanup, zero LLM latency",
              },
            ];
            const seen = new Set<string>([""]);
            for (const m of c.models) {
              const preferred = m.aliases?.[0] || m.id;
              if (!preferred || seen.has(preferred)) continue;
              seen.add(preferred);
              opts.push({
                value: preferred,
                label: preferred,
                detail: m.name && m.name !== preferred ? m.name : m.ownedBy,
                badge: m.status,
              });
            }
            const cur = c.config?.summarize.model?.trim() || "";
            if (cur && !seen.has(cur)) {
              opts.push({ value: cur, label: cur, detail: "Configured model" });
            }
            return opts;
          },
          buildPickerPatch: (next, c) => {
            const url = c.config?.summarize.url?.trim() || "http://127.0.0.1:8000/v1";
            return {
              patch: { summarize: { model: next, url: next ? url : c.config?.summarize.url ?? "" } },
              notice: next ? `Summarizer model → ${next}` : "Summarizer disabled (regex mode)",
            };
          },
        },
        {
          id: "summarizeUrl",
          category: "summarizer",
          label: "Summarizer Endpoint",
          controlType: "text",
          description:
            "OpenAI-compatible chat completions base URL (for llama-swap, Ollama, LM Studio, or cloud APIs). Saving re-scans models.",
          emptyDisplay: "http://127.0.0.1:8000/v1",
          placeholder: "http://127.0.0.1:8000/v1",
          validateText: validateOptionalHttpUrl,
          getTextValue: (c) => c.config?.summarize.url || "http://127.0.0.1:8000/v1",
          buildTextPatch: (next) => ({
            patch: { summarize: { url: next.trim() } },
            notice: "Updated summarizer endpoint",
            refreshResources: true,
          }),
        },
        {
          id: "summarizeTimeoutMs",
          category: "summarizer",
          label: "Summarizer Timeout",
          controlType: "slider",
          stops: SUMMARIZE_TIMEOUT_STOPS,
          description:
            "Maximum wait time for an LLM summary before falling back seamlessly to deterministic speech condensation.",
          isDimmed: (c) => !c.config?.summarize.model?.trim(),
          inactiveReason: (c) =>
            !c.config?.summarize.model?.trim()
              ? "Select a Summarizer Model above to enable LLM condensation."
              : null,
          getSliderValue: (c) => c.config?.summarize.timeoutMs ?? 8000,
          buildSliderPatch: (next) => ({
            patch: { summarize: { timeoutMs: next } },
            notice: `Summarizer timeout → ${Math.round(next / 1000)}s`,
          }),
        },
      ];

    case "ntfy":
      return [
        {
          id: "ntfyEnabled",
          category: "ntfy",
          label: "ntfy Push Alerts",
          controlType: "toggle",
          description:
            "Send mobile push notifications via ntfy with one-tap audio replay when you are away from your desk.",
          contextNote: (c) => {
            if (!c.config?.ntfy.enabled) return "Alerts are currently disabled.";
            if (!c.config?.ntfy.topic?.trim()) return "Set an ntfy Topic below to start receiving alerts.";
            return `Publishing to ${c.config.ntfy.serverUrl.replace(/\/+$/, "")}/${c.config.ntfy.topic}`;
          },
          getBool: (c) => Boolean(c.config?.ntfy.enabled),
          buildTogglePatch: (next) => ({
            patch: { ntfy: { enabled: next } },
            notice: `ntfy push alerts → ${next ? "ON" : "OFF"}`,
          }),
        },
        {
          id: "ntfyTopic",
          category: "ntfy",
          label: "ntfy Topic",
          controlType: "text",
          description:
            "Unique secret topic name subscribed in your ntfy mobile app. Treat topic names like private URLs.",
          emptyDisplay: "(not set)",
          placeholder: "my-private-rex-voice-topic",
          isDimmed: (c) => !c.config?.ntfy.enabled,
          inactiveReason: (c) =>
            !c.config?.ntfy.enabled ? "Enable ntfy Push Alerts above to send notifications." : null,
          validateText: (val) => {
            const t = val.trim();
            if (!t) return null;
            if (/\s/.test(t)) return "Topic cannot contain spaces";
            return null;
          },
          getTextValue: (c) => c.config?.ntfy.topic || "",
          buildTextPatch: (next) => ({
            patch: { ntfy: { topic: next.trim() } },
            notice: next.trim() ? `ntfy topic → ${next.trim()}` : "Cleared ntfy topic",
          }),
        },
        {
          id: "ntfyServerUrl",
          category: "ntfy",
          label: "ntfy Server URL",
          controlType: "text",
          description:
            "Base URL of the ntfy server (defaults to https://ntfy.sh, or point to your self-hosted ntfy instance).",
          emptyDisplay: "https://ntfy.sh",
          placeholder: "https://ntfy.sh",
          isDimmed: (c) => !c.config?.ntfy.enabled,
          inactiveReason: (c) =>
            !c.config?.ntfy.enabled ? "Enable ntfy Push Alerts above to use custom ntfy server." : null,
          validateText: validateRequiredHttpUrl,
          getTextValue: (c) => c.config?.ntfy.serverUrl || "https://ntfy.sh",
          buildTextPatch: (next) => ({
            patch: { ntfy: { serverUrl: next.trim() } },
            notice: `ntfy server → ${next.trim()}`,
          }),
        },
      ];
  }
}

export function getCategoryStatus(
  category: SettingsCategoryId,
  ctx: SettingsContext,
): { active: boolean; count: number } {
  const count = getSettingsForCategory(category, ctx).length;
  switch (category) {
    case "routing":
      return { active: getEffectiveMode(ctx) !== "off" && !ctx.health?.muted, count };
    case "tts":
      return { active: true, count };
    case "stt":
      return {
        active: Boolean(
          (ctx.config?.stt.backend ?? "auto") !== "http" || ctx.config?.stt.httpUrl?.trim(),
        ),
        count,
      };
    case "summarizer":
      return { active: Boolean(ctx.config?.summarize.model?.trim()), count };
    case "ntfy":
      return { active: Boolean(ctx.config?.ntfy.enabled && ctx.config?.ntfy.topic?.trim()), count };
  }
}

/**
 * Steps a non-text setting forward (+1) or backward (-1), returning the config patch to apply.
 */
export function computeSettingStep(
  item: SettingItemDef,
  dir: 1 | -1,
  ctx: SettingsContext,
  opts: { wrapSlider?: boolean } = {},
): SettingPatchResult | null {
  if (item.controlType === "toggle" && item.getBool && item.buildTogglePatch) {
    const cur = item.getBool(ctx);
    return item.buildTogglePatch(!cur, ctx);
  }
  if (item.controlType === "segmented" && item.segments && item.getSegmentValue && item.buildSegmentPatch) {
    const cur = item.getSegmentValue(ctx);
    const idx = item.segments.findIndex((s) => s.value === cur);
    const nextIdx = idx < 0 ? 0 : (idx + dir + item.segments.length) % item.segments.length;
    const next = item.segments[nextIdx];
    return next ? item.buildSegmentPatch(next.value, ctx) : null;
  }
  if (item.controlType === "slider" && item.stops && item.getSliderValue && item.buildSliderPatch) {
    const cur = item.getSliderValue(ctx);
    const idx = findClosestStopIndex(item.stops, cur);
    const nextIdx = opts.wrapSlider
      ? (idx + dir + item.stops.length) % item.stops.length
      : Math.max(0, Math.min(item.stops.length - 1, idx + dir));
    const next = item.stops[nextIdx];
    if (!next || nextIdx === idx) return null;
    return item.buildSliderPatch(next.value, ctx);
  }
  if (item.controlType === "picker" && item.getPickerOptions && item.getPickerValue && item.buildPickerPatch) {
    const options = item.getPickerOptions(ctx);
    if (options.length === 0) return null;
    const cur = item.getPickerValue(ctx);
    const idx = options.findIndex((o) => o.value === cur);
    const nextIdx = idx < 0 ? 0 : (idx + dir + options.length) % options.length;
    const next = options[nextIdx];
    return next ? item.buildPickerPatch(next.value, ctx) : null;
  }
  return null;
}

export function getSettingActionHint(item: SettingItemDef, ctx: SettingsContext): string {
  const preview = item.previewAction?.(ctx);
  const previewSuffix = preview
    ? preview.kind === "voice"
      ? ` · T preview ${preview.agent}`
      : ` · T play ${preview.cue}`
    : "";

  switch (item.controlType) {
    case "toggle":
      return `Space/Enter toggle${previewSuffix}`;
    case "segmented":
      return `←/→ select · Space cycle${previewSuffix}`;
    case "slider":
      return `←/→ adjust · Space next${previewSuffix}`;
    case "picker":
      return `Enter pick · ←/→ cycle${previewSuffix}`;
    case "text":
      return `Enter edit${previewSuffix}`;
  }
}
