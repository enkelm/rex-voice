import type { AudioDeviceInfo } from "../../audio/player.js";
import type {
  ClipRecord,
  CueName,
  DaemonHealth,
  DiscoveredModelInfo,
  PromptRecord,
  RexVoiceConfig,
} from "../../types.js";
import type { TextBuffer } from "./input.js";

export type TuiTab = "inbox" | "settings";
export type InboxView = "timeline" | "threads";
export type ToastSeverity = "info" | "success" | "warn" | "error";

export type SettingsCategoryId = "routing" | "tts" | "stt" | "summarizer" | "ntfy";

export interface ToastState {
  message: string;
  severity: ToastSeverity;
  expiresAt: number;
}

export interface ThreadGroup {
  key: string;
  agent: string;
  host: string;
  project: string;
  latest: ClipRecord;
  clips: ClipRecord[];
  unheardCount: number;
}

export interface PickerOption {
  value: string;
  label: string;
  detail?: string;
  badge?: string;
}

export interface PickerModalState {
  kind: "picker";
  settingId: string;
  title: string;
  subtitle?: string;
  options: PickerOption[];
  currentValue: string;
  selectedIndex: number;
  scrollOffset: number;
  filter: TextBuffer;
  previewKind?: "voice" | "cue";
  previewAgent?: string;
  onSelect: (value: string) => Promise<void>;
}

export interface TextModalState {
  kind: "text";
  settingId: string;
  title: string;
  description: string;
  placeholder?: string;
  buffer: TextBuffer;
  error?: string;
  validate?: (value: string) => string | null;
  onCommit: (value: string) => Promise<void>;
}

export interface PromptModalState {
  kind: "prompt";
  prompt: PromptRecord;
  buffer: TextBuffer;
  submitting: boolean;
  error?: string;
}

export interface HelpModalState {
  kind: "help";
  scrollOffset: number;
}

export type ModalState =
  | PickerModalState
  | TextModalState
  | PromptModalState
  | HelpModalState
  | null;

export interface SettingsContext {
  config: RexVoiceConfig | null;
  health: DaemonHealth | null;
  devices: readonly AudioDeviceInfo[];
  models: readonly DiscoveredModelInfo[];
  pocketVoices: readonly string[];
}

export interface TuiRenderState {
  cols: number;
  rows: number;
  activeTab: TuiTab;
  inboxView: InboxView;
  activeThreadKey: string | null;
  allClips: readonly ClipRecord[];
  pendingPrompts: readonly PromptRecord[];
  health: DaemonHealth | null;
  config: RexVoiceConfig | null;
  devices: readonly AudioDeviceInfo[];
  models: readonly DiscoveredModelInfo[];
  pocketVoices: readonly string[];
  sseConnected: boolean;
  currentPaneId?: string;
  // Inbox filter & selection state
  filterHost: string;
  filterProject: string;
  filterAgent: string;
  filterUnheardOnly: boolean;
  searchQuery: string;
  searchInputActive: boolean;
  searchBuffer: TextBuffer;
  showRawText: boolean;
  selectedIndex: number;
  scrollOffset: number;
  // Settings navigation state
  settingsCategory: SettingsCategoryId;
  settingsIndexByCategory: Record<SettingsCategoryId, number>;
  settingsScrollByCategory: Record<SettingsCategoryId, number>;
  // Transient UI state
  toast: ToastState | null;
  modal: ModalState;
}

export type SettingPreviewAction =
  | { kind: "voice"; agent: string; voice: string }
  | { kind: "cue"; cue: CueName };
