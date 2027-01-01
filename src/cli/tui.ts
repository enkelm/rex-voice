import { spawn } from "node:child_process";
import { basename } from "node:path";
import type { AudioDeviceInfo } from "../audio/player.js";
import type { VoiceDaemonClient } from "../daemon/client.js";
import { POCKET_TTS_VOICES } from "../daemon/web-ui.js";
import type {
  ClipRecord,
  ConfigUpdatePatch,
  CueName,
  DaemonHealth,
  DiscoveredModelInfo,
  PromptRecord,
  RexVoiceConfig,
  SttBackendName,
  SubagentMode,
  TtsBackendName,
  VoiceMode,
} from "../types.js";

const ANSI = {
  altScreenOn: "\x1b[?1049h",
  altScreenOff: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearHome: "\x1b[2J\x1b[H",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  inverse: "\x1b[7m",
  cyan: "\x1b[36m",
  blue: "\x1b[34m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
};

const MODE_ORDER: readonly VoiceMode[] = ["auto", "on", "off"];
const TTS_BACKENDS: readonly (TtsBackendName | "auto")[] = ["auto", "pocket-tts", "http", "say"];
const STT_BACKENDS: readonly (SttBackendName | "auto")[] = ["auto", "local-whisper", "http"];
const ANNOUNCE_MODES: readonly ("on-change" | "always" | "never")[] = [
  "on-change",
  "always",
  "never",
];
const SUBAGENT_MODES: readonly SubagentMode[] = ["suppress", "cue", "speak"];
const SUBAGENT_CUES: readonly CueName[] = ["done", "info", "success", "warn", "error", "prompt"];
const IDLE_THRESHOLDS_SEC = [120, 300, 600, 900, 1800] as const;
const DUCK_LEVEL_OPTIONS = [0, 0.1, 0.15, 0.25, 0.35, 0.5] as const;
const TTS_IDLE_OPTIONS_MS = [60_000, 180_000, 300_000, 600_000, 0] as const;
const SUMMARIZE_TIMEOUTS_MS = [4000, 8000, 12000, 20000] as const;

type TuiTab = "inbox" | "settings";
type InboxView = "timeline" | "threads";

interface ThreadGroup {
  key: string;
  agent: string;
  host: string;
  project: string;
  latest: ClipRecord;
  clips: ClipRecord[];
  unheardCount: number;
}

interface SettingRow {
  kind: "header" | "item";
  id?: string;
  label: string;
  value?: () => string;
  hint?: string;
  editableText?: boolean;
  getTextValue?: () => string;
  applyTextValue?: (val: string) => Promise<void>;
  step?: (dir: 1 | -1) => Promise<void>;
}

function shortHost(host?: string): string {
  return (host ?? "").replace(/\.local$/i, "");
}

function projectName(cwd?: string): string {
  if (!cwd?.trim()) return "";
  const cleaned = cwd.trim().replace(/[\\/]+$/, "");
  if (!cleaned || cleaned === "/") return "";
  return basename(cleaned);
}

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return "";
  if (diffSec < 60) return `${diffSec}s`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  if (maxLen <= 1) return singleLine.slice(0, maxLen);
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function wrapText(text: string, width: number, maxLines: number): string[] {
  const safeWidth = Math.max(10, width);
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    if (!word) continue;
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= safeWidth) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.length > 0) {
    const last = lines[maxLines - 1]!;
    if (last.length > safeWidth) {
      lines[maxLines - 1] = truncate(last, safeWidth);
    }
  }
  return lines;
}

function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;]*m/g, "");
}

function statusIcon(clip: ClipRecord): string {
  switch (clip.status) {
    case "playing":
      return `${ANSI.green}▶${ANSI.reset}`;
    case "unheard":
      return `${ANSI.yellow}●${ANSI.reset}`;
    case "queued":
      return `${ANSI.cyan}◷${ANSI.reset}`;
    case "failed":
      return `${ANSI.red}✗${ANSI.reset}`;
    default:
      return `${ANSI.gray}✓${ANSI.reset}`;
  }
}

function formatRouteBadge(health: DaemonHealth | null): string {
  if (!health) return `${ANSI.red}[OFFLINE]${ANSI.reset}`;
  if (health.muted) return `${ANSI.red}[MUTED]${ANSI.reset}`;
  if (health.mode === "off") return `${ANSI.gray}[OFF]${ANSI.reset}`;

  if (health.activeRoute === "rex-speaker" || health.rexSpeaker.streaming) {
    return `${ANSI.cyan}[${health.mode.toUpperCase()} → REX SPEAKER]${ANSI.reset}`;
  }
  if (health.mode === "on") {
    return `${ANSI.green}[LOCAL]${ANSI.reset}`;
  }
  if (health.activeRoute === "local") {
    const idle = health.desktopPresence?.idleSeconds;
    const suffix = typeof idle === "number" ? ` ${idle}s` : "";
    return `${ANSI.green}[AUTO → LOCAL${suffix}]${ANSI.reset}`;
  }
  if (health.activeRoute === "ntfy") {
    const reasonMap: Record<string, string> = {
      "screen-locked": "locked",
      "display-asleep": "screen off",
      "lid-closed": "lid closed",
      idle: "idle",
      "off-console": "away",
      "mic-in-use": "mic in use",
    };
    const why = reasonMap[health.desktopPresence?.reason ?? ""] ?? "away";
    return `${ANSI.yellow}[AUTO → NTFY ${why}]${ANSI.reset}`;
  }
  if (health.desktopPresence?.reason === "mic-in-use") {
    return `${ANSI.yellow}[AUTO → SILENT mic in use]${ANSI.reset}`;
  }
  return `${ANSI.gray}[AUTO → SILENT]${ANSI.reset}`;
}

function cycleList<T>(items: readonly T[], current: T, dir: 1 | -1): T {
  if (items.length === 0) return current;
  const idx = items.indexOf(current);
  if (idx < 0) return items[0]!;
  return items[(idx + dir + items.length) % items.length]!;
}

export interface RunVoiceTuiOptions {
  refreshIntervalMs?: number;
}

export async function runVoiceTui(
  client: VoiceDaemonClient,
  opts: RunVoiceTuiOptions = {},
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("rex-voice ui requires an interactive TTY");
  }

  let activeTab: TuiTab = "inbox";
  let inboxView: InboxView = "timeline";
  let activeThreadKey: string | null = null;

  let allClips: ClipRecord[] = [];
  let pendingPrompts: PromptRecord[] = [];
  let health: DaemonHealth | null = null;
  let config: RexVoiceConfig | null = null;
  let devices: AudioDeviceInfo[] = [];
  let models: DiscoveredModelInfo[] = [];
  let pocketVoices: string[] = [...POCKET_TTS_VOICES];

  // Inbox filters (Atuin-inspired)
  let filterHost = "";
  let filterProject = "";
  let filterAgent = "";
  let filterUnheardOnly = false;
  let searchQuery = "";
  let searchInputActive = false;
  let showRawText = false;

  // Selection & scroll
  let selectedIndex = 0;
  let scrollOffset = 0;
  let settingCursor = 1; // first selectable item index
  let settingScroll = 0;
  let textEditState: {
    label: string;
    value: string;
    onCommit: (val: string) => Promise<void>;
  } | null = null;
  let promptAnswerState: {
    prompt: PromptRecord;
    value: string;
    submitting: boolean;
  } | null = null;

  let statusNotice = "";
  let closed = false;
  const currentPaneId = process.env.REX_BLOCK?.trim() || undefined;

  const uniqueHosts = (): string[] =>
    Array.from(new Set(allClips.map((c) => shortHost(c.host)).filter(Boolean))).sort();

  const uniqueProjects = (): string[] =>
    Array.from(new Set(allClips.map((c) => projectName(c.cwd)).filter(Boolean))).sort();

  const uniqueAgents = (): string[] =>
    Array.from(new Set(allClips.map((c) => c.agent).filter(Boolean))).sort();

  const filteredClips = (): ClipRecord[] => {
    const q = searchQuery.trim().toLowerCase();
    return allClips.filter((c) => {
      if (filterHost && shortHost(c.host) !== filterHost) return false;
      if (filterProject && projectName(c.cwd) !== filterProject) return false;
      if (filterAgent && c.agent !== filterAgent) return false;
      if (filterUnheardOnly && c.status !== "unheard") return false;
      if (q) {
        const hay = [c.text, c.rawText, c.agent, c.host, projectName(c.cwd), c.voice, c.sink]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  };

  const threadKeyFor = (c: ClipRecord): string =>
    c.sessionId ||
    c.blockId ||
    `${shortHost(c.host)}:${c.agent}:${projectName(c.cwd) || "general"}`;

  const buildThreads = (clips: ClipRecord[]): ThreadGroup[] => {
    const map = new Map<string, ThreadGroup>();
    for (const c of clips) {
      const key = threadKeyFor(c);
      let grp = map.get(key);
      if (!grp) {
        grp = {
          key,
          agent: c.agent,
          host: shortHost(c.host),
          project: projectName(c.cwd) || "-",
          latest: c,
          clips: [],
          unheardCount: 0,
        };
        map.set(key, grp);
      }
      grp.clips.push(c);
      if (c.status === "unheard") grp.unheardCount += 1;
    }
    return Array.from(map.values());
  };

  const visibleInboxData = (): {
    mode: "clips" | "threads";
    clips: ClipRecord[];
    threads: ThreadGroup[];
  } => {
    const clips = filteredClips();
    if (inboxView === "threads" && !activeThreadKey) {
      return { mode: "threads", clips, threads: buildThreads(clips) };
    }
    if (inboxView === "threads" && activeThreadKey) {
      const scoped = clips.filter((c) => threadKeyFor(c) === activeThreadKey);
      return { mode: "clips", clips: scoped, threads: [] };
    }
    return { mode: "clips", clips, threads: [] };
  };

  const applyConfigPatch = async (patch: ConfigUpdatePatch, notice: string): Promise<void> => {
    try {
      const res = await client.updateConfig(patch);
      config = res.config;
      health = res.health;
      statusNotice = notice;
    } catch (err) {
      statusNotice = err instanceof Error ? err.message : "Config update failed";
    }
    render();
  };

  const modelChoices = (): string[] => {
    const out: string[] = [""]; // "" = off
    const seen = new Set<string>([""]);
    for (const m of models) {
      const preferred = m.aliases?.[0] || m.id;
      if (preferred && !seen.has(preferred)) {
        seen.add(preferred);
        out.push(preferred);
      }
    }
    const cur = config?.summarize.model?.trim() || "";
    if (cur && !seen.has(cur)) {
      out.push(cur);
    }
    return out;
  };

  const buildSettingRows = (): SettingRow[] => {
    const cfg = config;
    const rows: SettingRow[] = [];

    rows.push({ kind: "header", label: "Routing & Presence" });
    rows.push({
      kind: "item",
      id: "mode",
      label: "Global Mode",
      value: () => (health?.mode ?? cfg?.mode ?? "auto").toUpperCase(),
      hint: "auto (Rex Speaker / Desktop / ntfy) · on (always local) · off",
      step: async (dir) => {
        const cur = health?.mode ?? cfg?.mode ?? "auto";
        const next = cycleList(MODE_ORDER, cur, dir);
        await applyConfigPatch({ mode: next }, `Mode → ${next}`);
      },
    });
    rows.push({
      kind: "item",
      id: "presence",
      label: "Auto Desktop Presence",
      value: () => (cfg?.audio.desktopPresenceInAuto !== false ? "ON (play locally when active)" : "OFF (Rex Speaker / ntfy only)"),
      step: async () => {
        const next = cfg?.audio.desktopPresenceInAuto === false;
        await applyConfigPatch(
          { audio: { desktopPresenceInAuto: next } },
          `Desktop presence → ${next ? "ON" : "OFF"}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "suppressDuringMicUse",
      label: "Suppress during mic use",
      value: () => (cfg?.audio.suppressDuringMicUse !== false ? "ON (pause desktop speech)" : "OFF"),
      step: async () => {
        const next = cfg?.audio.suppressDuringMicUse === false;
        await applyConfigPatch(
          { audio: { suppressDuringMicUse: next } },
          `Suppress during mic use → ${next ? "ON" : "OFF"}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "duckOtherAudio",
      label: "Duck Other Audio (macOS)",
      value: () => {
        if (cfg?.audio.duckOtherAudio === false) return "OFF";
        const lvl = cfg?.audio.duckLevel ?? 0.25;
        return lvl === 0 ? "ON (mute other apps)" : `ON (lower to ${Math.round(lvl * 100)}%)`;
      },
      step: async () => {
        const next = cfg?.audio.duckOtherAudio === false;
        await applyConfigPatch(
          { audio: { duckOtherAudio: next } },
          `Duck other audio → ${next ? "ON" : "OFF"}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "duckLevel",
      label: "Duck Level",
      value: () => {
        const lvl = cfg?.audio.duckLevel ?? 0.25;
        return lvl === 0 ? "0% (mute)" : `${Math.round(lvl * 100)}%`;
      },
      step: async (dir) => {
        const cur = cfg?.audio.duckLevel ?? 0.25;
        const closest = DUCK_LEVEL_OPTIONS.reduce((best, opt) =>
          Math.abs(opt - cur) < Math.abs(best - cur) ? opt : best,
        );
        const next = cycleList(DUCK_LEVEL_OPTIONS, closest, dir);
        await applyConfigPatch(
          { audio: { duckLevel: next } },
          `Duck level → ${next === 0 ? "0% (mute)" : `${Math.round(next * 100)}%`}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "idleThreshold",
      label: "Desktop Idle Threshold",
      value: () => `${Math.round((cfg?.audio.desktopIdleThresholdSec ?? 300) / 60)} min`,
      step: async (dir) => {
        const cur = cfg?.audio.desktopIdleThresholdSec ?? 300;
        const next = cycleList(IDLE_THRESHOLDS_SEC, cur as (typeof IDLE_THRESHOLDS_SEC)[number], dir);
        await applyConfigPatch(
          { audio: { desktopIdleThresholdSec: next } },
          `Idle threshold → ${Math.round(next / 60)}m`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "device",
      label: "Local Output Device",
      value: () => cfg?.audio.preferDevice || "System Default",
      step: async (dir) => {
        const names = ["", ...devices.map((d) => d.name)];
        const cur = cfg?.audio.preferDevice || "";
        const next = cycleList(names, cur, dir);
        await applyConfigPatch(
          { audio: { preferDevice: next } },
          `Output device → ${next || "System Default"}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "announce",
      label: "Announce Agent/Project",
      value: () => cfg?.audio.announceSource ?? "on-change",
      step: async (dir) => {
        const cur = cfg?.audio.announceSource ?? "on-change";
        const next = cycleList(ANNOUNCE_MODES, cur, dir);
        await applyConfigPatch({ audio: { announceSource: next } }, `Announce → ${next}`);
      },
    });
    rows.push({
      kind: "item",
      id: "subagentMode",
      label: "Subagent Replies",
      value: () => cfg?.audio.subagentMode ?? "suppress",
      step: async (dir) => {
        const cur = cfg?.audio.subagentMode ?? "suppress";
        const next = cycleList(SUBAGENT_MODES, cur, dir);
        await applyConfigPatch({ audio: { subagentMode: next } }, `Subagent mode → ${next}`);
      },
    });
    rows.push({
      kind: "item",
      id: "subagentCue",
      label: "Subagent Cue Earcon",
      value: () => cfg?.audio.subagentCue ?? "done",
      step: async (dir) => {
        const cur = cfg?.audio.subagentCue ?? "done";
        const next = cycleList(SUBAGENT_CUES, cur, dir);
        await applyConfigPatch({ audio: { subagentCue: next } }, `Subagent cue → ${next}`);
      },
    });

    rows.push({ kind: "header", label: "Text-to-Speech (TTS)" });
    rows.push({
      kind: "item",
      id: "ttsBackend",
      label: "TTS Engine",
      value: () => cfg?.tts.backend ?? "auto",
      step: async (dir) => {
        const cur = cfg?.tts.backend ?? "auto";
        const next = cycleList(TTS_BACKENDS, cur, dir);
        await applyConfigPatch({ tts: { backend: next } }, `TTS backend → ${next}`);
      },
    });
    rows.push({
      kind: "item",
      id: "ttsIdle",
      label: "TTS Idle Unload",
      value: () => {
        const ms = cfg?.tts.idleTimeoutMs ?? 180_000;
        return ms === 0 ? "never" : `${Math.round(ms / 60_000)} min`;
      },
      step: async (dir) => {
        const cur = cfg?.tts.idleTimeoutMs ?? 180_000;
        const next = cycleList(TTS_IDLE_OPTIONS_MS, cur as (typeof TTS_IDLE_OPTIONS_MS)[number], dir);
        await applyConfigPatch(
          { tts: { idleTimeoutMs: next } },
          `TTS unload → ${next === 0 ? "never" : `${Math.round(next / 60_000)}m`}`,
        );
      },
    });

    const agents = Object.keys(
      cfg?.tts.agentVoices ?? { agy: "cosette", claude: "alba", codex: "marius", pi: "fantine" },
    );
    for (const agent of agents) {
      rows.push({
        kind: "item",
        id: `voice:${agent}`,
        label: `Voice (${agent})`,
        value: () => cfg?.tts.agentVoices[agent] ?? "alba",
        step: async (dir) => {
          const cur = cfg?.tts.agentVoices[agent] ?? "alba";
          const next = cycleList(pocketVoices, cur, dir);
          await applyConfigPatch(
            { tts: { agentVoices: { [agent]: next } } },
            `${agent} voice → ${next}`,
          );
        },
      });
    }

    rows.push({ kind: "header", label: "Speech-to-Text (STT)" });
    rows.push({
      kind: "item",
      id: "sttBackend",
      label: "STT backend",
      value: () => cfg?.stt?.backend ?? "auto",
      step: async (dir) => {
        const cur = cfg?.stt?.backend ?? "auto";
        const next = cycleList(STT_BACKENDS, cur, dir);
        await applyConfigPatch({ stt: { backend: next } }, `STT backend → ${next}`);
      },
    });
    rows.push({
      kind: "item",
      id: "sttHttpUrl",
      label: "STT HTTP URL",
      value: () => cfg?.stt?.httpUrl || "(none)",
      editableText: true,
      getTextValue: () => cfg?.stt?.httpUrl || "",
      applyTextValue: async (val) => {
        await applyConfigPatch({ stt: { httpUrl: val.trim() } }, "Updated STT HTTP URL");
      },
    });
    rows.push({
      kind: "item",
      id: "sttHttpModel",
      label: "STT model",
      value: () => cfg?.stt?.httpModel || "whisper-1",
      editableText: true,
      getTextValue: () => cfg?.stt?.httpModel || "whisper-1",
      applyTextValue: async (val) => {
        await applyConfigPatch({ stt: { httpModel: val.trim() } }, "Updated STT model");
      },
    });

    rows.push({ kind: "header", label: "Voice-Memo Summarizer (LLM)" });
    rows.push({
      kind: "item",
      id: "sumModel",
      label: "Summarizer Model",
      value: () => {
        const m = cfg?.summarize.model?.trim();
        if (!m) return "Off (deterministic regex)";
        const found = models.find((x) => x.id === m || x.aliases?.includes(m));
        return found?.name ? `${m} (${found.name})` : m;
      },
      step: async (dir) => {
        const choices = modelChoices();
        const cur = cfg?.summarize.model?.trim() || "";
        const next = cycleList(choices, cur, dir);
        const url = cfg?.summarize.url?.trim() || "http://127.0.0.1:8000/v1";
        await applyConfigPatch(
          { summarize: { model: next, url: next ? url : "" } },
          next ? `Summarizer model → ${next}` : "Summarizer disabled",
        );
      },
    });
    rows.push({
      kind: "item",
      id: "sumUrl",
      label: "Summarizer Endpoint",
      value: () => cfg?.summarize.url || "http://127.0.0.1:8000/v1",
      editableText: true,
      getTextValue: () => cfg?.summarize.url || "http://127.0.0.1:8000/v1",
      applyTextValue: async (val) => {
        await applyConfigPatch({ summarize: { url: val.trim() } }, `Summarizer URL updated`);
        await refreshSettingsResources();
      },
    });
    rows.push({
      kind: "item",
      id: "sumTimeout",
      label: "Summarizer Timeout",
      value: () => `${Math.round((cfg?.summarize.timeoutMs ?? 8000) / 1000)}s`,
      step: async (dir) => {
        const cur = cfg?.summarize.timeoutMs ?? 8000;
        const next = cycleList(
          SUMMARIZE_TIMEOUTS_MS,
          cur as (typeof SUMMARIZE_TIMEOUTS_MS)[number],
          dir,
        );
        await applyConfigPatch(
          { summarize: { timeoutMs: next } },
          `Summarizer timeout → ${Math.round(next / 1000)}s`,
        );
      },
    });

    rows.push({ kind: "header", label: "Mobile Push (ntfy)" });
    rows.push({
      kind: "item",
      id: "ntfyEnabled",
      label: "ntfy Push Alerts",
      value: () => (cfg?.ntfy.enabled ? "ENABLED" : "DISABLED"),
      step: async () => {
        const next = !cfg?.ntfy.enabled;
        await applyConfigPatch(
          { ntfy: { enabled: next } },
          `ntfy alerts → ${next ? "ENABLED" : "DISABLED"}`,
        );
      },
    });
    rows.push({
      kind: "item",
      id: "ntfyTopic",
      label: "ntfy Topic",
      value: () => cfg?.ntfy.topic || "(none)",
      editableText: true,
      getTextValue: () => cfg?.ntfy.topic || "",
      applyTextValue: async (val) => {
        await applyConfigPatch({ ntfy: { topic: val.trim() } }, "Updated ntfy topic");
      },
    });

    return rows;
  };

  const refreshSettingsResources = async (): Promise<void> => {
    try {
      const [cfgRes, devList] = await Promise.all([client.getConfig(), client.listDevices()]);
      config = cfgRes.config;
      if (cfgRes.pocketVoices?.length) pocketVoices = cfgRes.pocketVoices;
      devices = devList;
      const modelRes = await client.listModels(config.summarize.url || "http://127.0.0.1:8000/v1");
      models = modelRes.models;
    } catch {
      // Non-fatal if daemon offline or llama-swap unreachable.
    }
  };

  const refresh = async (notice?: string): Promise<void> => {
    try {
      const [h, list, prompts] = await Promise.all([
        client.health(1500),
        client.listClips({ limit: 150 }),
        client.listPrompts({ status: "pending" }).catch(() => [] as PromptRecord[]),
      ]);
      health = h;
      allClips = list;
      pendingPrompts = prompts;
      if (!config) {
        await refreshSettingsResources();
      }
      const view = visibleInboxData();
      const count = view.mode === "threads" ? view.threads.length : view.clips.length;
      if (selectedIndex >= count) {
        selectedIndex = Math.max(0, count - 1);
      }
      if (notice !== undefined) statusNotice = notice;
    } catch (err) {
      health = null;
      statusNotice = err instanceof Error ? err.message : "Daemon offline";
    }
    render();
  };

  const oldestPendingPrompt = (): PromptRecord | undefined => {
    if (pendingPrompts.length === 0) return undefined;
    return [...pendingPrompts].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  };

  const submitPromptAnswer = async (promptId: string, answer: string): Promise<void> => {
    if (promptAnswerState) {
      promptAnswerState.submitting = true;
    }
    statusNotice = "Sending reply…";
    render();
    try {
      await client.respondPrompt(promptId, answer, "tui");
      promptAnswerState = null;
      await refresh(`Answered prompt: ${truncate(answer, 28)}`);
    } catch (err) {
      promptAnswerState = null;
      statusNotice = err instanceof Error ? err.message : "Failed to answer prompt";
      await refresh();
    }
  };

  const moveSettingCursor = (rows: SettingRow[], dir: 1 | -1): void => {
    let next = settingCursor;
    for (let i = 0; i < rows.length; i += 1) {
      next = Math.max(0, Math.min(rows.length - 1, next + dir));
      if (rows[next]?.kind === "item") {
        settingCursor = next;
        return;
      }
    }
  };

  const render = (): void => {
    if (closed) return;
    const cols = Math.max(46, process.stdout.columns || 88);
    const rowsTotal = Math.max(14, process.stdout.rows || 26);
    const out: string[] = [ANSI.clearHome];

    // Header line 1: Brand + Tabs + Live Route + Counts
    const tab1 =
      activeTab === "inbox"
        ? `${ANSI.inverse}${ANSI.bold} 1:Inbox ${ANSI.reset}`
        : `${ANSI.dim} 1:Inbox ${ANSI.reset}`;
    const tab2 =
      activeTab === "settings"
        ? `${ANSI.inverse}${ANSI.bold} 2:Settings ${ANSI.reset}`
        : `${ANSI.dim} 2:Settings ${ANSI.reset}`;
    const paneOverride = currentPaneId ? health?.paneModes[currentPaneId] : undefined;
    const paneTag = paneOverride ? ` ${ANSI.magenta}[pane:${paneOverride}]${ANSI.reset}` : "";
    const micTag =
      health?.desktopPresence?.reason === "mic-in-use" &&
      (health.mode === "on" || health.activeRoute === "rex-speaker")
        ? ` ${ANSI.yellow}[mic-in-use]${ANSI.reset}`
        : "";
    const promptTag =
      pendingPrompts.length > 0
        ? ` ${ANSI.inverse}${ANSI.yellow}${ANSI.bold} ${pendingPrompts.length} ${pendingPrompts.length === 1 ? "prompt" : "prompts"} [A] ${ANSI.reset}`
        : "";
    const ttsRss = health?.tts.warm && health.tts.rssBytes
      ? `${Math.round(health.tts.rssBytes / (1024 * 1024))}MB`
      : "0MB";
    const rightMeta = health
      ? `${ANSI.yellow}${health.unheardCount} unheard${ANSI.reset} · ${ANSI.dim}${health.tts.backend} ${ttsRss}${ANSI.reset}`
      : `${ANSI.red}offline${ANSI.reset}`;

    out.push(
      `${ANSI.bold}${ANSI.cyan} rex-voice${ANSI.reset} ${tab1}${tab2}  ${formatRouteBadge(health)}${micTag}${paneTag}${promptTag}  ${rightMeta}`,
    );
    out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);

    if (activeTab === "inbox") {
      // Filter bar (Atuin-inspired)
      const view = visibleInboxData();
      const chip = (label: string, val: string, active: boolean) =>
        active
          ? `${ANSI.cyan}${ANSI.bold}${label}:${val}${ANSI.reset}`
          : `${ANSI.dim}${label}:${val}${ANSI.reset}`;

      const searchLabel = searchInputActive
        ? `${ANSI.inverse} /${searchQuery}█ ${ANSI.reset}`
        : searchQuery
          ? `${ANSI.green}/${searchQuery}${ANSI.reset}`
          : `${ANSI.dim}/:search${ANSI.reset}`;

      const filterBar = activeThreadKey
        ? ` ${ANSI.cyan}${ANSI.bold}Thread view${ANSI.reset} ${ANSI.dim}(Esc/Bksp back)${ANSI.reset}  ${searchLabel}`
        : ` ${chip("h:host", filterHost || "all", Boolean(filterHost))}  ` +
          `${chip("p:proj", filterProject || "all", Boolean(filterProject))}  ` +
          `${chip("a:agent", filterAgent || "all", Boolean(filterAgent))}  ` +
          `${chip("u:unheard", filterUnheardOnly ? "yes" : "all", filterUnheardOnly)}  ` +
          `${chip("t:view", inboxView, inboxView === "threads")}  ` +
          `${searchLabel}`;
      out.push(filterBar);
      out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);

      const detailHeight = 6;
      const promptChoices = promptAnswerState?.prompt.choices ?? [];
      const footerHeight = promptAnswerState ? (promptChoices.length > 0 ? 5 : 4) : 2;
      const listHeight = Math.max(3, rowsTotal - 4 - detailHeight - footerHeight);

      const itemCount = view.mode === "threads" ? view.threads.length : view.clips.length;
      if (selectedIndex >= itemCount) selectedIndex = Math.max(0, itemCount - 1);
      if (selectedIndex < scrollOffset) scrollOffset = selectedIndex;
      if (selectedIndex >= scrollOffset + listHeight) {
        scrollOffset = selectedIndex - listHeight + 1;
      }

      const showHost = cols >= 78;
      const showProject = cols >= 62;

      if (itemCount === 0) {
        out.push(`${ANSI.dim}  No matching voice clips. Press x to clear filters.${ANSI.reset}`);
        for (let i = 1; i < listHeight; i += 1) out.push("");
      } else if (view.mode === "threads") {
        for (let r = 0; r < listHeight; r += 1) {
          const idx = scrollOffset + r;
          const th = view.threads[idx];
          if (!th) {
            out.push("");
            continue;
          }
          const isSel = idx === selectedIndex;
          const icon = th.unheardCount > 0 ? `${ANSI.yellow}●${ANSI.reset}` : `${ANSI.gray}✓${ANSI.reset}`;
          const age = formatRelativeTime(th.latest.createdAt).padStart(3, " ");
          const hostCol = showHost ? `${truncate(th.host || "-", 9).padEnd(9, " ")} ` : "";
          const agentCol = `${truncate(th.agent, 7).padEnd(7, " ")} `;
          const projCol = showProject ? `${truncate(th.project || "-", 13).padEnd(13, " ")} ` : "";
          const countCol = `[${th.clips.length}]`.padStart(4, " ");
          const prefixLen = 2 + 2 + 4 + hostCol.length + agentCol.length + projCol.length + countCol.length + 2;
          const preview = truncate(th.latest.text, Math.max(10, cols - prefixLen));
          const line =
            `${isSel ? "›" : " "} ${icon} ${ANSI.dim}${age}${ANSI.reset} ` +
            `${ANSI.gray}${hostCol}${ANSI.reset}${ANSI.cyan}${agentCol}${ANSI.reset}` +
            `${ANSI.blue}${projCol}${ANSI.reset}${ANSI.yellow}${countCol}${ANSI.reset}  ${preview}`;
          out.push(
            isSel ? `${ANSI.inverse}${truncate(stripAnsi(line), cols).padEnd(cols, " ")}${ANSI.reset}` : line,
          );
        }
      } else {
        for (let r = 0; r < listHeight; r += 1) {
          const idx = scrollOffset + r;
          const clip = view.clips[idx];
          if (!clip) {
            out.push("");
            continue;
          }
          const isSel = idx === selectedIndex;
          const age = formatRelativeTime(clip.createdAt).padStart(3, " ");
          const hostCol = showHost ? `${truncate(shortHost(clip.host) || "-", 9).padEnd(9, " ")} ` : "";
          const agentCol = `${truncate(clip.agent, 7).padEnd(7, " ")} `;
          const projCol = showProject ? `${truncate(projectName(clip.cwd) || "-", 13).padEnd(13, " ")} ` : "";
          const dur = clip.durationMs ? `${(clip.durationMs / 1000).toFixed(1)}s`.padStart(5, " ") : "     ";
          const prefixLen = 2 + 2 + 4 + hostCol.length + agentCol.length + projCol.length + 5 + 2;
          const preview = truncate(clip.text, Math.max(10, cols - prefixLen));
          const line =
            `${isSel ? "›" : " "} ${statusIcon(clip)} ${ANSI.dim}${age}${ANSI.reset} ` +
            `${ANSI.gray}${hostCol}${ANSI.reset}${ANSI.cyan}${agentCol}${ANSI.reset}` +
            `${ANSI.blue}${projCol}${ANSI.reset}${ANSI.dim}${dur}${ANSI.reset}  ${preview}`;
          out.push(
            isSel ? `${ANSI.inverse}${truncate(stripAnsi(line), cols).padEnd(cols, " ")}${ANSI.reset}` : line,
          );
        }
      }

      // Detail pane
      out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);
      const selectedClip =
        view.mode === "threads" ? view.threads[selectedIndex]?.latest : view.clips[selectedIndex];
      if (selectedClip) {
        const hasRaw = Boolean(selectedClip.rawText && selectedClip.rawText.trim() !== selectedClip.text.trim());
        const textModeBadge = showRawText && hasRaw ? "[ORIGINAL]" : "[VOICE MEMO]";
        const meta = [
          textModeBadge,
          shortHost(selectedClip.host) || null,
          projectName(selectedClip.cwd) ? `proj:${projectName(selectedClip.cwd)}` : null,
          `agent:${selectedClip.agent}`,
          selectedClip.voice ? `voice:${selectedClip.voice}` : null,
          selectedClip.sink ? `sink:${selectedClip.sink}` : null,
          selectedClip.source ? `src:${selectedClip.source}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        out.push(`${ANSI.dim} ${truncate(meta, cols - 2)}${ANSI.reset}`);
        const content = showRawText && hasRaw ? selectedClip.rawText! : selectedClip.text;
        const wrapped = wrapText(content, cols - 2, detailHeight - 2);
        for (let i = 0; i < detailHeight - 2; i += 1) {
          out.push(` ${wrapped[i] ?? ""}`);
        }
      } else {
        for (let i = 0; i < detailHeight - 1; i += 1) out.push("");
      }

      // Footer
      out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);
      if (promptAnswerState) {
        const p = promptAnswerState.prompt;
        const headerPrefix = ` Prompt [${p.agent}]: `;
        out.push(
          `${ANSI.bold}${ANSI.yellow}${headerPrefix}${ANSI.reset}${truncate(p.question, Math.max(10, cols - headerPrefix.length - 1))}`,
        );
        if (promptChoices.length > 0) {
          const choicesStr = promptChoices.map((c, idx) => `[${idx + 1}] ${c}`).join("  ");
          out.push(
            ` ${ANSI.cyan}Choices:${ANSI.reset} ${truncate(choicesStr, Math.max(10, cols - 10))}`,
          );
        }
        const replyLine = promptAnswerState.submitting
          ? ` ${ANSI.dim}Sending reply…${ANSI.reset}`
          : ` ${ANSI.bold}Reply:${ANSI.reset} ${truncate(promptAnswerState.value, Math.max(10, cols - 10))}█`;
        out.push(replyLine);
        const hint =
          promptChoices.length > 0
            ? ` 1-${promptChoices.length}:pick choice  Type+Enter:send  Bksp:del  Esc:cancel`
            : " Type answer  Enter:send  Bksp:del  Esc:cancel";
        const footer = statusNotice ? `${hint} | ${statusNotice}` : hint;
        out.push(`${ANSI.dim}${truncate(footer, cols)}${ANSI.reset}`);
      } else {
        const promptHint = pendingPrompts.length > 0 ? "A:answer  " : "";
        const keys = searchInputActive
          ? " Type to filter · Enter:done · Bksp:delete · Esc:clear"
          : ` Enter:play  ${promptHint}b:brief  c:catchup  o:mode  P:pane  m:mute  s:stop  r:latest  v:raw  g:pane  x:reset  Tab:cfg  q:quit`;
        const footer = statusNotice ? `${keys} | ${statusNotice}` : keys;
        out.push(`${ANSI.dim}${truncate(footer, cols)}${ANSI.reset}`);
      }
    } else {
      // Settings tab
      const rows = buildSettingRows();
      if (rows[settingCursor]?.kind !== "item") {
        settingCursor = rows.findIndex((r) => r.kind === "item");
        if (settingCursor < 0) settingCursor = 0;
      }

      const footerHeight = 3;
      const listHeight = Math.max(4, rowsTotal - 2 - footerHeight);
      if (settingCursor < settingScroll) settingScroll = settingCursor;
      if (settingCursor >= settingScroll + listHeight) {
        settingScroll = settingCursor - listHeight + 1;
      }

      const labelWidth = Math.min(28, Math.max(18, Math.floor(cols * 0.34)));

      for (let r = 0; r < listHeight; r += 1) {
        const idx = settingScroll + r;
        const row = rows[idx];
        if (!row) {
          out.push("");
          continue;
        }
        if (row.kind === "header") {
          out.push(` ${ANSI.bold}${ANSI.cyan}▸ ${row.label}${ANSI.reset}`);
          continue;
        }
        const isSel = idx === settingCursor;
        const valStr = row.value ? row.value() : "";
        const editMark = row.editableText ? " [edit]" : " ◀ ▶";
        const maxVal = Math.max(10, cols - labelWidth - 10);
        const line = ` ${isSel ? "›" : " "} ${row.label.padEnd(labelWidth, " ")} ${ANSI.green}${truncate(valStr, maxVal)}${ANSI.reset}${ANSI.dim}${editMark}${ANSI.reset}`;
        out.push(
          isSel ? `${ANSI.inverse}${truncate(stripAnsi(line), cols).padEnd(cols, " ")}${ANSI.reset}` : line,
        );
      }

      out.push(`${ANSI.dim}${"─".repeat(cols)}${ANSI.reset}`);
      if (textEditState) {
        out.push(
          ` ${ANSI.bold}${ANSI.yellow}Edit ${textEditState.label}:${ANSI.reset} ${textEditState.value}█`,
        );
        out.push(`${ANSI.dim} Enter:save  Esc:cancel  Bksp:delete${ANSI.reset}`);
      } else {
        const modelInfo = models.length
          ? `${models.length} model(s) discovered from ${config?.summarize.url || "llama-swap"}`
          : `No models loaded yet (press R to query ${config?.summarize.url || "http://127.0.0.1:8000/v1"})`;
        out.push(`${ANSI.dim} ${truncate(statusNotice || modelInfo, cols - 2)}${ANSI.reset}`);
        out.push(
          `${ANSI.dim}${truncate(" j/k:move  Enter/←/→:change  T:test voice  R:refresh models & devices  Tab:inbox  q:quit", cols)}${ANSI.reset}`,
        );
      }
    }

    process.stdout.write(out.join("\n"));
  };

  const focusRexPane = (blockId?: string): void => {
    if (!blockId) {
      statusNotice = "No Rex pane associated with clip";
      render();
      return;
    }
    try {
      const child = spawn("rex", ["focus", blockId], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      statusNotice = `Focused pane ${blockId}`;
    } catch {
      statusNotice = "Failed to invoke rex focus";
    }
    render();
  };

  await new Promise<void>((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    let refreshTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (refreshTimer) clearInterval(refreshTimer);
      stdin.off("data", onData);
      process.stdout.off("resize", onResize);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (stdin.isTTY) {
        try {
          stdin.setRawMode(Boolean(wasRaw));
        } catch {
          // Ignore raw mode restore errors.
        }
      }
      stdin.pause();
      process.stdout.write(`${ANSI.showCursor}${ANSI.altScreenOff}`);
      resolve();
    };

    const onResize = () => render();
    const onSignal = () => cleanup();

    const handleKey = async (input: string) => {
      if (input === "\x03") {
        cleanup();
        return;
      }

      // Prompt-answer bar input mode
      if (promptAnswerState) {
        if (promptAnswerState.submitting) return;
        if (input === "\x1b") {
          promptAnswerState = null;
          statusNotice = "Prompt reply cancelled";
          render();
          return;
        }
        if (input === "\r" || input === "\n") {
          const answer = promptAnswerState.value.trim();
          if (!answer) {
            statusNotice = "Type an answer or press a choice number";
            render();
            return;
          }
          await submitPromptAnswer(promptAnswerState.prompt.id, answer);
          return;
        }
        if (input === "\x7f" || input === "\b") {
          promptAnswerState.value = promptAnswerState.value.slice(0, -1);
          render();
          return;
        }
        const choices = promptAnswerState.prompt.choices ?? [];
        if (promptAnswerState.value === "" && choices.length > 0 && /^[1-9]$/.test(input)) {
          const choiceIdx = Number(input) - 1;
          if (choiceIdx >= 0 && choiceIdx < choices.length) {
            await submitPromptAnswer(promptAnswerState.prompt.id, choices[choiceIdx]!);
            return;
          }
        }
        if (!input.startsWith("\x1b") && !/[\x00-\x1f\x7f]/.test(input)) {
          promptAnswerState.value += input;
          render();
        }
        return;
      }

      // Inline text edit mode (Settings)
      if (textEditState) {
        if (input === "\x1b") {
          textEditState = null;
          statusNotice = "Edit cancelled";
          render();
          return;
        }
        if (input === "\r" || input === "\n") {
          const state = textEditState;
          textEditState = null;
          await state.onCommit(state.value);
          render();
          return;
        }
        if (input === "\x7f" || input === "\b") {
          textEditState.value = textEditState.value.slice(0, -1);
          render();
          return;
        }
        if (input.length === 1 && input >= " ") {
          textEditState.value += input;
          render();
        }
        return;
      }

      // Live search input mode (Inbox)
      if (searchInputActive) {
        if (input === "\x1b") {
          searchInputActive = false;
          searchQuery = "";
          selectedIndex = 0;
          render();
          return;
        }
        if (input === "\r" || input === "\n") {
          searchInputActive = false;
          render();
          return;
        }
        if (input === "\x7f" || input === "\b") {
          searchQuery = searchQuery.slice(0, -1);
          selectedIndex = 0;
          render();
          return;
        }
        if (input.length === 1 && input >= " ") {
          searchQuery += input;
          selectedIndex = 0;
          render();
        }
        return;
      }

      // Global quit & tab switching
      if (input === "q") {
        cleanup();
        return;
      }
      if (input === "\x1b") {
        if (activeTab === "inbox" && activeThreadKey) {
          activeThreadKey = null;
          selectedIndex = 0;
          render();
          return;
        }
        cleanup();
        return;
      }
      if (input === "\t") {
        activeTab = activeTab === "inbox" ? "settings" : "inbox";
        if (activeTab === "settings") await refreshSettingsResources();
        render();
        return;
      }
      if (input === "1") {
        activeTab = "inbox";
        render();
        return;
      }
      if (input === "2") {
        activeTab = "settings";
        await refreshSettingsResources();
        render();
        return;
      }
      if (input === "A") {
        const oldest = oldestPendingPrompt();
        if (!oldest) {
          statusNotice = "No pending prompts";
          render();
          return;
        }
        activeTab = "inbox";
        promptAnswerState = { prompt: oldest, value: "", submitting: false };
        statusNotice = "";
        render();
        return;
      }

      if (activeTab === "settings") {
        const rows = buildSettingRows();
        if (input === "j" || input === "\x1b[B") {
          moveSettingCursor(rows, 1);
          render();
          return;
        }
        if (input === "k" || input === "\x1b[A") {
          moveSettingCursor(rows, -1);
          render();
          return;
        }
        const currentRow = rows[settingCursor];
        if (input === "\x1b[C" || input === "l") {
          if (currentRow?.step) await currentRow.step(1);
          return;
        }
        if (input === "\x1b[D" || input === "h") {
          if (currentRow?.step) await currentRow.step(-1);
          return;
        }
        if (input === "\r" || input === "\n" || input === " ") {
          if (currentRow?.editableText && currentRow.getTextValue && currentRow.applyTextValue) {
            textEditState = {
              label: currentRow.label,
              value: currentRow.getTextValue(),
              onCommit: currentRow.applyTextValue,
            };
            render();
            return;
          }
          if (currentRow?.step) await currentRow.step(1);
          return;
        }
        if (input === "T") {
          try {
            await client.speak({
              text: "Voice settings check. Your current audio device and voice engine are working.",
              agent: "agy",
              source: "cli",
              forceSpeak: true,
            });
            await refresh("Playing live test clip");
          } catch (err) {
            statusNotice = err instanceof Error ? err.message : "Test voice failed";
            render();
          }
          return;
        }
        if (input === "R") {
          await refreshSettingsResources();
          await refresh(`Refreshed (${models.length} models, ${devices.length} devices)`);
        }
        return;
      }

      // Inbox tab navigation & controls
      const view = visibleInboxData();
      const count = view.mode === "threads" ? view.threads.length : view.clips.length;

      if (input === "j" || input === "\x1b[B") {
        if (count > 0) {
          selectedIndex = Math.min(count - 1, selectedIndex + 1);
          render();
        }
        return;
      }
      if (input === "k" || input === "\x1b[A") {
        if (count > 0) {
          selectedIndex = Math.max(0, selectedIndex - 1);
          render();
        }
        return;
      }
      if (input === "\x7f" || input === "\b") {
        if (activeThreadKey) {
          activeThreadKey = null;
          selectedIndex = 0;
          render();
        }
        return;
      }
      if (input === "/") {
        searchInputActive = true;
        render();
        return;
      }
      if (input === "h") {
        const list = ["", ...uniqueHosts()];
        filterHost = cycleList(list, filterHost, 1);
        selectedIndex = 0;
        render();
        return;
      }
      if (input === "p") {
        const list = ["", ...uniqueProjects()];
        filterProject = cycleList(list, filterProject, 1);
        selectedIndex = 0;
        render();
        return;
      }
      if (input === "a") {
        const list = ["", ...uniqueAgents()];
        filterAgent = cycleList(list, filterAgent, 1);
        selectedIndex = 0;
        render();
        return;
      }
      if (input === "u") {
        filterUnheardOnly = !filterUnheardOnly;
        selectedIndex = 0;
        render();
        return;
      }
      if (input === "t") {
        inboxView = inboxView === "timeline" ? "threads" : "timeline";
        activeThreadKey = null;
        selectedIndex = 0;
        render();
        return;
      }
      if (input === "v") {
        showRawText = !showRawText;
        render();
        return;
      }
      if (input === "x") {
        filterHost = "";
        filterProject = "";
        filterAgent = "";
        filterUnheardOnly = false;
        searchQuery = "";
        activeThreadKey = null;
        selectedIndex = 0;
        statusNotice = "Cleared filters";
        render();
        return;
      }
      if (input === "\r" || input === "\n" || input === " ") {
        if (view.mode === "threads") {
          const th = view.threads[selectedIndex];
          if (th) {
            activeThreadKey = th.key;
            selectedIndex = 0;
            render();
          }
          return;
        }
        const selected = view.clips[selectedIndex];
        if (!selected) return;
        try {
          await client.replay(selected.id);
          await refresh(`Replaying ${selected.id}`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Replay failed";
          render();
        }
        return;
      }
      if (input === "r") {
        try {
          const res = await client.replay();
          await refresh(res.clip ? `Replaying latest (${res.clip.id})` : "No clip to replay");
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Replay failed";
          render();
        }
        return;
      }
      if (input === "s") {
        try {
          await client.stop();
          await refresh("Stopped playback");
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Stop failed";
          render();
        }
        return;
      }
      if (input === "m") {
        try {
          if (health?.muted) {
            await client.unmute();
            await refresh("Unmuted");
          } else {
            await client.mute();
            await refresh("Muted");
          }
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Mute toggle failed";
          render();
        }
        return;
      }
      if (input === "o") {
        const current = health?.mode ?? "auto";
        const next = cycleList(MODE_ORDER, current, 1);
        try {
          await client.setMode(next);
          await refresh(`Mode → ${next}`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Mode switch failed";
          render();
        }
        return;
      }
      if (input === "P") {
        if (!currentPaneId) {
          statusNotice = "Not running inside a Rex pane (REX_BLOCK unset)";
          render();
          return;
        }
        const curPaneMode = health?.paneModes[currentPaneId];
        const cycle: Array<VoiceMode | undefined> = [undefined, "on", "off", "auto"];
        const next = cycleList(cycle, curPaneMode, 1);
        try {
          if (next === undefined) {
            await client.clearPaneMode(currentPaneId);
            await refresh("Pane mode → inherit global");
          } else {
            await client.setMode(next, currentPaneId);
            await refresh(`Pane mode → ${next}`);
          }
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Pane mode switch failed";
          render();
        }
        return;
      }
      if (input === "c") {
        try {
          const res = await client.catchup();
          await refresh(`Catchup queued ${res.queued} clip(s)`);
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Catchup failed";
          render();
        }
        return;
      }
      if (input === "b") {
        statusNotice = "Generating briefing…";
        render();
        try {
          const res = await client.briefing({ markHeard: true });
          const count = res.includedClipIds.length;
          if (count > 0) {
            await refresh(`Briefing queued (${count} ${count === 1 ? "clip" : "clips"})`);
          } else {
            await refresh("No unheard clips");
          }
        } catch (err) {
          statusNotice = err instanceof Error ? err.message : "Briefing failed";
          render();
        }
        return;
      }
      if (input === "g") {
        const target =
          view.mode === "threads" ? view.threads[selectedIndex]?.latest : view.clips[selectedIndex];
        focusRexPane(target?.blockId);
        return;
      }
      if (input === "R") {
        await refreshSettingsResources();
        await refresh("Refreshed");
      }
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      void handleKey(str);
    };

    process.stdout.write(`${ANSI.altScreenOn}${ANSI.hideCursor}`);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stdout.on("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    refreshTimer = setInterval(() => {
      if (!textEditState && !searchInputActive && !promptAnswerState) {
        void refresh();
      }
    }, opts.refreshIntervalMs ?? 2500);
    refreshTimer.unref();

    void refresh();
  });
}
