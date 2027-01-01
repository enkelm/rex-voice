import { spawn } from "node:child_process";
import type { AudioDeviceInfo } from "../../audio/player.js";
import type { VoiceDaemonClient } from "../../daemon/client.js";
import { POCKET_TTS_VOICES } from "../../daemon/web-ui.js";
import type {
  ClipRecord,
  ConfigUpdatePatch,
  CueName,
  DaemonHealth,
  DiscoveredModelInfo,
  PromptRecord,
  RexVoiceConfig,
  VoiceEvent,
  VoiceMode,
} from "../../types.js";
import { truncatePlain } from "./ansi.js";
import { type KeyEvent, TextBuffer } from "./input.js";
import {
  computeInboxLayout,
  getVisibleInboxData,
  projectName,
  renderInbox,
  shortHost,
} from "./render-inbox.js";
import {
  computePickerVisibleRows,
  filterPickerOptions,
  renderModalOverlay,
} from "./render-modals.js";
import {
  computeSettingsLayout,
  makeSettingsContext,
  renderSettings,
} from "./render-settings.js";
import {
  computeSettingStep,
  getSettingsForCategory,
  SETTINGS_CATEGORIES,
  type SettingItemDef,
} from "./settings-schema.js";
import type {
  InboxView,
  ModalState,
  SettingsCategoryId,
  ToastSeverity,
  ToastState,
  TuiRenderState,
  TuiTab,
} from "./types.js";

const MODE_ORDER: readonly VoiceMode[] = ["auto", "on", "off"];
const TOAST_TTL_MS = 3500;

function cycleList<T>(items: readonly T[], current: T, dir: 1 | -1): T {
  if (items.length === 0) return current;
  const idx = items.indexOf(current);
  if (idx < 0) return items[0]!;
  return items[(idx + dir + items.length) % items.length]!;
}

export interface TuiControllerOptions {
  client: VoiceDaemonClient;
  currentPaneId?: string;
  onRender?: () => void;
  onQuit?: () => void;
  focusPane?: (blockId: string) => void;
  now?: () => number;
}

export function renderTuiFrame(state: TuiRenderState): string[] {
  const base = state.activeTab === "inbox" ? renderInbox(state) : renderSettings(state);
  if (state.modal) {
    return renderModalOverlay(base, state.modal, state.cols, state.rows);
  }
  return base;
}

export class TuiController {
  private readonly client: VoiceDaemonClient;
  private readonly currentPaneId?: string;
  private readonly onRender?: () => void;
  private readonly onQuit?: () => void;
  private readonly focusPaneFn: (blockId: string) => void;
  private readonly now: () => number;

  // Core data state
  activeTab: TuiTab = "inbox";
  inboxView: InboxView = "timeline";
  activeThreadKey: string | null = null;
  allClips: ClipRecord[] = [];
  pendingPrompts: PromptRecord[] = [];
  health: DaemonHealth | null = null;
  config: RexVoiceConfig | null = null;
  devices: AudioDeviceInfo[] = [];
  models: DiscoveredModelInfo[] = [];
  pocketVoices: string[] = [...POCKET_TTS_VOICES];
  sseConnected = false;

  // Inbox filters & selection
  filterHost = "";
  filterProject = "";
  filterAgent = "";
  filterUnheardOnly = false;
  searchQuery = "";
  searchInputActive = false;
  readonly searchBuffer = new TextBuffer("");
  showRawText = false;
  selectedIndex = 0;
  scrollOffset = 0;

  // Settings navigation
  settingsCategory: SettingsCategoryId = "routing";
  settingsIndexByCategory: Record<SettingsCategoryId, number> = {
    routing: 0,
    tts: 0,
    stt: 0,
    summarizer: 0,
    ntfy: 0,
  };
  settingsScrollByCategory: Record<SettingsCategoryId, number> = {
    routing: 0,
    tts: 0,
    stt: 0,
    summarizer: 0,
    ntfy: 0,
  };

  // Modals & toast
  modal: ModalState = null;
  toast: ToastState | null = null;
  private toastTimer: NodeJS.Timeout | null = null;
  private lastCols = 88;
  private lastRows = 26;

  constructor(opts: TuiControllerOptions) {
    this.client = opts.client;
    this.currentPaneId = opts.currentPaneId;
    this.onRender = opts.onRender;
    this.onQuit = opts.onQuit;
    this.now = opts.now ?? (() => Date.now());
    this.focusPaneFn =
      opts.focusPane ??
      ((blockId: string) => {
        const child = spawn("rex", ["focus", blockId], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
      });
  }

  dispose(): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  isInputLocked(): boolean {
    return this.modal !== null || this.searchInputActive;
  }

  setToast(message: string, severity: ToastSeverity = "info", ttlMs = TOAST_TTL_MS): void {
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    const clean = message.trim();
    if (!clean) {
      this.toast = null;
      return;
    }
    const expiresAt = this.now() + ttlMs;
    this.toast = { message: clean, severity, expiresAt };
    if (ttlMs > 0) {
      this.toastTimer = setTimeout(() => {
        this.toastTimer = null;
        if (this.toast && this.now() >= this.toast.expiresAt) {
          this.toast = null;
          this.emitRender();
        }
      }, ttlMs + 25);
      this.toastTimer.unref();
    }
  }

  clearExpiredToast(): void {
    if (this.toast && this.now() >= this.toast.expiresAt) {
      this.toast = null;
    }
  }

  setSseConnected(connected: boolean): void {
    if (this.sseConnected === connected) return;
    this.sseConnected = connected;
    if (!this.isInputLocked()) {
      this.emitRender();
    }
  }

  applySseEvent(event: VoiceEvent): boolean {
    if (event.type === "snapshot") {
      const data = event.data as {
        health?: DaemonHealth;
        pendingPrompts?: PromptRecord[];
      };
      if (data.health) this.health = data.health;
      if (Array.isArray(data.pendingPrompts)) this.pendingPrompts = data.pendingPrompts;
      if (!this.isInputLocked()) this.emitRender();
      return false;
    }
    // Non-snapshot events trigger a lightweight debounced refresh by caller.
    return true;
  }

  getRenderState(cols: number, rows: number): TuiRenderState {
    this.lastCols = cols;
    this.lastRows = rows;
    this.clearExpiredToast();
    return {
      cols,
      rows,
      activeTab: this.activeTab,
      inboxView: this.inboxView,
      activeThreadKey: this.activeThreadKey,
      allClips: this.allClips,
      pendingPrompts: this.pendingPrompts,
      health: this.health,
      config: this.config,
      devices: this.devices,
      models: this.models,
      pocketVoices: this.pocketVoices,
      sseConnected: this.sseConnected,
      currentPaneId: this.currentPaneId,
      filterHost: this.filterHost,
      filterProject: this.filterProject,
      filterAgent: this.filterAgent,
      filterUnheardOnly: this.filterUnheardOnly,
      searchQuery: this.searchQuery,
      searchInputActive: this.searchInputActive,
      searchBuffer: this.searchBuffer,
      showRawText: this.showRawText,
      selectedIndex: this.selectedIndex,
      scrollOffset: this.scrollOffset,
      settingsCategory: this.settingsCategory,
      settingsIndexByCategory: { ...this.settingsIndexByCategory },
      settingsScrollByCategory: { ...this.settingsScrollByCategory },
      toast: this.toast,
      modal: this.modal,
    };
  }

  renderLines(cols: number, rows: number): string[] {
    return renderTuiFrame(this.getRenderState(cols, rows));
  }

  private emitRender(): void {
    this.onRender?.();
  }

  private uniqueHosts(): string[] {
    return Array.from(new Set(this.allClips.map((c) => shortHost(c.host)).filter(Boolean))).sort();
  }

  private uniqueProjects(): string[] {
    return Array.from(new Set(this.allClips.map((c) => projectName(c.cwd)).filter(Boolean))).sort();
  }

  private uniqueAgents(): string[] {
    return Array.from(new Set(this.allClips.map((c) => c.agent).filter(Boolean))).sort();
  }

  private oldestPendingPrompt(): PromptRecord | undefined {
    if (this.pendingPrompts.length === 0) return undefined;
    return [...this.pendingPrompts].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    )[0];
  }

  async refreshSettingsResources(): Promise<void> {
    try {
      const [cfgRes, devList] = await Promise.all([
        this.client.getConfig(),
        this.client.listDevices(),
      ]);
      this.config = cfgRes.config;
      if (cfgRes.pocketVoices?.length) this.pocketVoices = cfgRes.pocketVoices;
      this.devices = devList;
      const modelRes = await this.client.listModels(
        this.config.summarize.url || "http://127.0.0.1:8000/v1",
      );
      this.models = modelRes.models;
    } catch {
      // Non-fatal if daemon offline or model endpoint unreachable.
    }
  }

  async refresh(opts: { notice?: string; severity?: ToastSeverity; silent?: boolean } = {}): Promise<void> {
    try {
      const [h, list, prompts] = await Promise.all([
        this.client.health(1500),
        this.client.listClips({ limit: 150 }),
        this.client.listPrompts({ status: "pending" }).catch(() => [] as PromptRecord[]),
      ]);
      this.health = h;
      this.allClips = list;
      this.pendingPrompts = prompts;
      if (!this.config) {
        await this.refreshSettingsResources();
      }
      const view = getVisibleInboxData(this.getRenderState(this.lastCols, this.lastRows));
      const count = view.mode === "threads" ? view.threads.length : view.clips.length;
      if (this.selectedIndex >= count) {
        this.selectedIndex = Math.max(0, count - 1);
      }
      if (opts.notice) {
        this.setToast(opts.notice, opts.severity ?? "success");
      }
    } catch (err) {
      this.health = null;
      if (!opts.silent) {
        this.setToast(err instanceof Error ? err.message : "Daemon offline", "error");
      }
    }
    // Never disrupt active modal/input typing on silent background refreshes
    if (!opts.silent || !this.isInputLocked()) {
      this.emitRender();
    }
  }

  private async applyConfigPatch(
    patch: ConfigUpdatePatch,
    notice: string,
    refreshResources = false,
  ): Promise<void> {
    try {
      const res = await this.client.updateConfig(patch);
      this.config = res.config;
      this.health = res.health;
      this.setToast(notice, "success");
      if (refreshResources) {
        await this.refreshSettingsResources();
      }
    } catch (err) {
      this.setToast(err instanceof Error ? err.message : "Config update failed", "error");
    }
    this.emitRender();
  }

  private async submitPromptAnswer(promptId: string, answer: string): Promise<void> {
    if (this.modal?.kind === "prompt") {
      this.modal.submitting = true;
      this.modal.error = undefined;
      this.emitRender();
    }
    try {
      await this.client.respondPrompt(promptId, answer, "tui");
      this.modal = null;
      await this.refresh({
        notice: `Answered prompt: ${truncatePlain(answer, 32)}`,
        severity: "success",
      });
    } catch (err) {
      if (this.modal?.kind === "prompt") {
        this.modal.submitting = false;
        this.modal.error = err instanceof Error ? err.message : "Failed to send reply";
      } else {
        this.setToast(err instanceof Error ? err.message : "Failed to answer prompt", "error");
      }
      this.emitRender();
    }
  }

  private async runPreview(
    action: { kind: "voice"; agent: string; voice?: string } | { kind: "cue"; cue: CueName },
  ): Promise<void> {
    try {
      if (action.kind === "cue") {
        const res = await this.client.playCue({ cue: action.cue, forcePlay: true });
        this.setToast(
          res.played ? `Played cue: ${action.cue}` : `Cue skipped (${res.reason ?? "muted"})`,
          res.played ? "success" : "warn",
        );
      } else {
        const voiceLabel = action.voice ? `${action.agent} (${action.voice})` : action.agent;
        await this.client.speak({
          text: `Voice check for ${action.agent}. Your audio output and voice engine are ready.`,
          agent: action.agent,
          voice: action.voice,
          source: "cli",
          forceSpeak: true,
        });
        this.setToast(`Previewing ${voiceLabel}`, "success");
      }
    } catch (err) {
      this.setToast(err instanceof Error ? err.message : "Preview failed", "error");
    }
    this.emitRender();
  }

  private openPickerForSetting(item: SettingItemDef): void {
    const ctx = makeSettingsContext(this.getRenderState(this.lastCols, this.lastRows));
    const options = item.getPickerOptions?.(ctx) ?? [];
    const currentValue = item.getPickerValue?.(ctx) ?? "";
    const activeIdx = Math.max(
      0,
      options.findIndex((o) => o.value === currentValue),
    );
    this.modal = {
      kind: "picker",
      settingId: item.id,
      title: item.label,
      options,
      currentValue,
      selectedIndex: activeIdx,
      scrollOffset: 0,
      filter: new TextBuffer(""),
      previewKind: item.pickerPreviewKind,
      previewAgent: item.pickerPreviewAgent,
      onSelect: async (val: string) => {
        const res = item.buildPickerPatch?.(val, ctx);
        if (res) {
          await this.applyConfigPatch(res.patch, res.notice, res.refreshResources);
        }
      },
    };
    this.emitRender();
  }

  private openTextModalForSetting(item: SettingItemDef): void {
    const ctx = makeSettingsContext(this.getRenderState(this.lastCols, this.lastRows));
    const initial = item.getTextValue?.(ctx) ?? "";
    this.modal = {
      kind: "text",
      settingId: item.id,
      title: item.label,
      description: item.description,
      placeholder: item.placeholder,
      buffer: new TextBuffer(initial),
      validate: item.validateText,
      onCommit: async (val: string) => {
        const res = item.buildTextPatch?.(val, ctx);
        if (res) {
          await this.applyConfigPatch(res.patch, res.notice, res.refreshResources);
        }
      },
    };
    this.emitRender();
  }

  private clampInboxSelection(count: number, listHeight: number): void {
    if (count <= 0) {
      this.selectedIndex = 0;
      this.scrollOffset = 0;
      return;
    }
    this.selectedIndex = Math.max(0, Math.min(count - 1, this.selectedIndex));
    if (this.selectedIndex < this.scrollOffset) {
      this.scrollOffset = this.selectedIndex;
    } else if (this.selectedIndex >= this.scrollOffset + listHeight) {
      this.scrollOffset = this.selectedIndex - listHeight + 1;
    }
  }

  private clampSettingsSelection(count: number, listHeight: number): void {
    const cat = this.settingsCategory;
    if (count <= 0) {
      this.settingsIndexByCategory[cat] = 0;
      this.settingsScrollByCategory[cat] = 0;
      return;
    }
    let idx = this.settingsIndexByCategory[cat] ?? 0;
    let scroll = this.settingsScrollByCategory[cat] ?? 0;
    idx = Math.max(0, Math.min(count - 1, idx));
    if (idx < scroll) scroll = idx;
    if (idx >= scroll + listHeight) scroll = idx - listHeight + 1;
    this.settingsIndexByCategory[cat] = idx;
    this.settingsScrollByCategory[cat] = scroll;
  }

  private switchSettingsCategory(dir: 1 | -1): void {
    const ids = SETTINGS_CATEGORIES.map((c) => c.id);
    this.settingsCategory = cycleList(ids, this.settingsCategory, dir);
    this.emitRender();
  }

  async handleKey(ev: KeyEvent): Promise<void> {
    // Ctrl+C always exits cleanly
    if (ev.name === "ctrl" && ev.char === "c") {
      this.onQuit?.();
      return;
    }

    // 1. Modal input routing
    if (this.modal) {
      await this.handleModalKey(ev);
      return;
    }

    // 2. Live search input mode in Inbox
    if (this.searchInputActive) {
      if (ev.name === "escape") {
        this.searchInputActive = false;
        this.searchBuffer.clear();
        this.searchQuery = "";
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      if (ev.name === "enter") {
        this.searchInputActive = false;
        this.searchQuery = this.searchBuffer.value;
        this.emitRender();
        return;
      }
      if (this.searchBuffer.handleKey(ev)) {
        this.searchQuery = this.searchBuffer.value;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
      }
      return;
    }

    // 3. Global bindings (outside modal/search)
    if (ev.name === "char" && ev.char === "q") {
      this.onQuit?.();
      return;
    }

    if (ev.name === "char" && ev.char === "?") {
      this.modal = { kind: "help", scrollOffset: 0 };
      this.emitRender();
      return;
    }

    // Esc NEVER quits the application — safe dismiss only.
    if (ev.name === "escape") {
      if (this.activeTab === "inbox" && this.activeThreadKey) {
        this.activeThreadKey = null;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      if (this.activeTab === "inbox" && this.searchQuery) {
        this.searchQuery = "";
        this.searchBuffer.clear();
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.setToast("Cleared search filter", "info");
        this.emitRender();
      }
      return;
    }

    if (ev.name === "tab" || ev.name === "backtab") {
      this.activeTab = this.activeTab === "inbox" ? "settings" : "inbox";
      if (this.activeTab === "settings") {
        await this.refreshSettingsResources();
      }
      this.emitRender();
      return;
    }

    if (ev.name === "char" && ev.char === "1") {
      if (this.activeTab !== "inbox") {
        this.activeTab = "inbox";
        this.emitRender();
      }
      return;
    }

    if (ev.name === "char" && ev.char === "2") {
      this.activeTab = "settings";
      await this.refreshSettingsResources();
      this.emitRender();
      return;
    }

    if (ev.name === "char" && ev.char === "A") {
      const oldest = this.oldestPendingPrompt();
      if (!oldest) {
        this.setToast("No pending prompts", "info");
        this.emitRender();
        return;
      }
      this.modal = {
        kind: "prompt",
        prompt: oldest,
        buffer: new TextBuffer(""),
        submitting: false,
      };
      this.emitRender();
      return;
    }

    // Ignore stray bracketed paste outside text inputs
    if (ev.name === "paste") {
      return;
    }

    if (this.activeTab === "settings") {
      await this.handleSettingsKey(ev);
      return;
    }

    await this.handleInboxKey(ev);
  }

  private async handleModalKey(ev: KeyEvent): Promise<void> {
    const modal = this.modal;
    if (!modal) return;

    if (modal.kind === "help") {
      if (
        ev.name === "escape" ||
        ev.name === "enter" ||
        ev.name === "space" ||
        (ev.name === "char" && (ev.char === "?" || ev.char === "q"))
      ) {
        this.modal = null;
        this.emitRender();
        return;
      }
      if (ev.name === "down" || (ev.name === "char" && ev.char === "j")) {
        modal.scrollOffset += 1;
        this.emitRender();
      } else if (ev.name === "up" || (ev.name === "char" && ev.char === "k")) {
        modal.scrollOffset = Math.max(0, modal.scrollOffset - 1);
        this.emitRender();
      } else if (ev.name === "pagedown") {
        modal.scrollOffset += 6;
        this.emitRender();
      } else if (ev.name === "pageup") {
        modal.scrollOffset = Math.max(0, modal.scrollOffset - 6);
        this.emitRender();
      } else if (ev.name === "home") {
        modal.scrollOffset = 0;
        this.emitRender();
      } else if (ev.name === "end") {
        modal.scrollOffset = 999;
        this.emitRender();
      }
      return;
    }

    if (modal.kind === "prompt") {
      if (modal.submitting) return;
      if (ev.name === "escape") {
        this.modal = null;
        this.setToast("Prompt reply cancelled", "info");
        this.emitRender();
        return;
      }
      if (ev.name === "enter") {
        const answer = modal.buffer.value.trim();
        if (!answer) {
          modal.error = "Type a reply or press a choice number";
          this.emitRender();
          return;
        }
        await this.submitPromptAnswer(modal.prompt.id, answer);
        return;
      }
      const choices = modal.prompt.choices ?? [];
      if (
        ev.name === "char" &&
        ev.char &&
        modal.buffer.value === "" &&
        choices.length > 0 &&
        /^[1-9]$/.test(ev.char)
      ) {
        const choiceIdx = Number(ev.char) - 1;
        if (choiceIdx >= 0 && choiceIdx < choices.length) {
          await this.submitPromptAnswer(modal.prompt.id, choices[choiceIdx]!);
          return;
        }
      }
      if (modal.buffer.handleKey(ev)) {
        modal.error = undefined;
        this.emitRender();
      }
      return;
    }

    if (modal.kind === "text") {
      if (ev.name === "escape") {
        this.modal = null;
        this.setToast("Edit cancelled", "info");
        this.emitRender();
        return;
      }
      if (ev.name === "enter") {
        const val = modal.buffer.value;
        const validationErr = modal.validate?.(val) ?? null;
        if (validationErr) {
          modal.error = validationErr;
          this.emitRender();
          return;
        }
        const commit = modal.onCommit;
        this.modal = null;
        await commit(val);
        return;
      }
      if (modal.buffer.handleKey(ev)) {
        modal.error = undefined;
        this.emitRender();
      }
      return;
    }

    if (modal.kind === "picker") {
      if (ev.name === "escape") {
        this.modal = null;
        this.emitRender();
        return;
      }

      const filtered = filterPickerOptions(modal.options, modal.filter.value);
      const listRows = computePickerVisibleRows(this.lastRows, modal.options.length);

      const moveTo = (nextIdx: number) => {
        if (filtered.length === 0) {
          modal.selectedIndex = 0;
          modal.scrollOffset = 0;
          return;
        }
        modal.selectedIndex = Math.max(0, Math.min(filtered.length - 1, nextIdx));
        if (modal.selectedIndex < modal.scrollOffset) {
          modal.scrollOffset = modal.selectedIndex;
        } else if (modal.selectedIndex >= modal.scrollOffset + listRows) {
          modal.scrollOffset = modal.selectedIndex - listRows + 1;
        }
      };

      if (ev.name === "down") {
        moveTo(modal.selectedIndex + 1);
        this.emitRender();
        return;
      }
      if (ev.name === "up") {
        moveTo(modal.selectedIndex - 1);
        this.emitRender();
        return;
      }
      if (ev.name === "pagedown") {
        moveTo(modal.selectedIndex + Math.max(1, listRows - 1));
        this.emitRender();
        return;
      }
      if (ev.name === "pageup") {
        moveTo(modal.selectedIndex - Math.max(1, listRows - 1));
        this.emitRender();
        return;
      }
      if (ev.name === "home") {
        moveTo(0);
        this.emitRender();
        return;
      }
      if (ev.name === "end") {
        moveTo(filtered.length - 1);
        this.emitRender();
        return;
      }
      if (ev.name === "enter") {
        const chosen = filtered[modal.selectedIndex];
        if (!chosen) return;
        const onSelect = modal.onSelect;
        this.modal = null;
        await onSelect(chosen.value);
        return;
      }
      // Ctrl+P inside voice/cue picker auditions the highlighted choice live!
      if (ev.name === "ctrl" && ev.char === "p" && modal.previewKind) {
        const chosen = filtered[modal.selectedIndex];
        if (chosen) {
          if (modal.previewKind === "cue") {
            await this.runPreview({ kind: "cue", cue: chosen.value as CueName });
          } else {
            await this.runPreview({
              kind: "voice",
              agent: modal.previewAgent ?? "agy",
              voice: chosen.value,
            });
          }
        }
        return;
      }
      if (modal.filter.handleKey(ev)) {
        modal.selectedIndex = 0;
        modal.scrollOffset = 0;
        this.emitRender();
      }
    }
  }

  private async handleSettingsKey(ev: KeyEvent): Promise<void> {
    const ctx = makeSettingsContext(this.getRenderState(this.lastCols, this.lastRows));
    const items = getSettingsForCategory(this.settingsCategory, ctx);
    const layout = computeSettingsLayout(this.lastCols, this.lastRows);
    const cat = this.settingsCategory;

    // Category switching
    if (ev.name === "char" && (ev.char === "[" || ev.char === "H")) {
      this.switchSettingsCategory(-1);
      return;
    }
    if (ev.name === "char" && (ev.char === "]" || ev.char === "L")) {
      this.switchSettingsCategory(1);
      return;
    }

    // Vertical navigation
    if (ev.name === "down" || (ev.name === "char" && ev.char === "j")) {
      this.settingsIndexByCategory[cat] = (this.settingsIndexByCategory[cat] ?? 0) + 1;
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }
    if (ev.name === "up" || (ev.name === "char" && ev.char === "k")) {
      this.settingsIndexByCategory[cat] = (this.settingsIndexByCategory[cat] ?? 0) - 1;
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }
    if (ev.name === "pagedown") {
      this.settingsIndexByCategory[cat] =
        (this.settingsIndexByCategory[cat] ?? 0) + Math.max(1, layout.listHeight - 1);
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }
    if (ev.name === "pageup") {
      this.settingsIndexByCategory[cat] =
        (this.settingsIndexByCategory[cat] ?? 0) - Math.max(1, layout.listHeight - 1);
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }
    if (ev.name === "home") {
      this.settingsIndexByCategory[cat] = 0;
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }
    if (ev.name === "end") {
      this.settingsIndexByCategory[cat] = Math.max(0, items.length - 1);
      this.clampSettingsSelection(items.length, layout.listHeight);
      this.emitRender();
      return;
    }

    const currentIdx = Math.max(
      0,
      Math.min(items.length - 1, this.settingsIndexByCategory[cat] ?? 0),
    );
    const focused = items[currentIdx];

    // Quick step left/right on toggles, segmented, sliders, and pickers
    if (ev.name === "right" || (ev.name === "char" && ev.char === "l")) {
      if (focused) {
        const res = computeSettingStep(focused, 1, ctx);
        if (res) {
          await this.applyConfigPatch(res.patch, res.notice, res.refreshResources);
        }
      }
      return;
    }
    if (ev.name === "left" || (ev.name === "char" && ev.char === "h")) {
      if (focused) {
        const res = computeSettingStep(focused, -1, ctx);
        if (res) {
          await this.applyConfigPatch(res.patch, res.notice, res.refreshResources);
        }
      }
      return;
    }

    // Activate focused control: toggle/cycle, open Picker Modal, or open Text Input Modal
    if (ev.name === "enter" || ev.name === "space") {
      if (!focused) return;
      if (focused.controlType === "text") {
        this.openTextModalForSetting(focused);
        return;
      }
      if (focused.controlType === "picker") {
        this.openPickerForSetting(focused);
        return;
      }
      const res = computeSettingStep(focused, 1, ctx, { wrapSlider: true });
      if (res) {
        await this.applyConfigPatch(res.patch, res.notice, res.refreshResources);
      }
      return;
    }

    // Context-aware preview (T)
    if (ev.name === "char" && ev.char === "T") {
      const action = focused?.previewAction?.(ctx) ?? { kind: "voice" as const, agent: "agy" };
      await this.runPreview(action);
      return;
    }

    // Refresh devices & LLM models (R)
    if (ev.name === "char" && ev.char === "R") {
      await this.refreshSettingsResources();
      await this.refresh({
        notice: `Refreshed (${this.models.length} models, ${this.devices.length} devices)`,
        severity: "info",
      });
    }
  }

  private async handleInboxKey(ev: KeyEvent): Promise<void> {
    const state = this.getRenderState(this.lastCols, this.lastRows);
    const view = getVisibleInboxData(state);
    const count = view.mode === "threads" ? view.threads.length : view.clips.length;
    const layout = computeInboxLayout(this.lastRows, this.pendingPrompts.length > 0);

    // Navigation
    if (ev.name === "down" || (ev.name === "char" && ev.char === "j")) {
      if (count > 0) {
        this.selectedIndex += 1;
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }
    if (ev.name === "up" || (ev.name === "char" && ev.char === "k")) {
      if (count > 0) {
        this.selectedIndex -= 1;
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }
    if (ev.name === "pagedown") {
      if (count > 0) {
        this.selectedIndex += Math.max(1, layout.listHeight - 1);
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }
    if (ev.name === "pageup") {
      if (count > 0) {
        this.selectedIndex -= Math.max(1, layout.listHeight - 1);
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }
    if (ev.name === "home") {
      if (count > 0) {
        this.selectedIndex = 0;
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }
    if (ev.name === "end") {
      if (count > 0) {
        this.selectedIndex = count - 1;
        this.clampInboxSelection(count, layout.listHeight);
        this.emitRender();
      }
      return;
    }

    if (ev.name === "backspace") {
      if (this.activeThreadKey) {
        this.activeThreadKey = null;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
      }
      return;
    }

    if (ev.name === "enter" || ev.name === "space") {
      if (view.mode === "threads") {
        const th = view.threads[this.selectedIndex];
        if (th) {
          this.activeThreadKey = th.key;
          this.selectedIndex = 0;
          this.scrollOffset = 0;
          this.emitRender();
        }
        return;
      }
      const selected = view.clips[this.selectedIndex];
      if (!selected) return;
      try {
        await this.client.replay(selected.id);
        await this.refresh({ notice: `Replaying ${selected.id}`, severity: "success" });
      } catch (err) {
        this.setToast(err instanceof Error ? err.message : "Replay failed", "error");
        this.emitRender();
      }
      return;
    }

    if (ev.name !== "char" || !ev.char) return;

    switch (ev.char) {
      case "/": {
        this.searchBuffer.setValue(this.searchQuery, true);
        this.searchInputActive = true;
        this.emitRender();
        return;
      }
      case "h": {
        this.filterHost = cycleList(["", ...this.uniqueHosts()], this.filterHost, 1);
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      case "p": {
        this.filterProject = cycleList(["", ...this.uniqueProjects()], this.filterProject, 1);
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      case "a": {
        this.filterAgent = cycleList(["", ...this.uniqueAgents()], this.filterAgent, 1);
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      case "u": {
        this.filterUnheardOnly = !this.filterUnheardOnly;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      case "t": {
        this.inboxView = this.inboxView === "timeline" ? "threads" : "timeline";
        this.activeThreadKey = null;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.emitRender();
        return;
      }
      case "v": {
        this.showRawText = !this.showRawText;
        this.emitRender();
        return;
      }
      case "x": {
        this.filterHost = "";
        this.filterProject = "";
        this.filterAgent = "";
        this.filterUnheardOnly = false;
        this.searchQuery = "";
        this.searchBuffer.clear();
        this.activeThreadKey = null;
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.setToast("Cleared filters", "info");
        this.emitRender();
        return;
      }
      case "r": {
        try {
          const res = await this.client.replay();
          await this.refresh({
            notice: res.clip ? `Replaying latest (${res.clip.id})` : "No clip to replay",
            severity: res.clip ? "success" : "info",
          });
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Replay failed", "error");
          this.emitRender();
        }
        return;
      }
      case "s": {
        try {
          await this.client.stop();
          await this.refresh({ notice: "Stopped playback", severity: "info" });
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Stop failed", "error");
          this.emitRender();
        }
        return;
      }
      case "m": {
        try {
          if (this.health?.muted) {
            await this.client.unmute();
            await this.refresh({ notice: "Unmuted", severity: "success" });
          } else {
            await this.client.mute();
            await this.refresh({ notice: "Muted", severity: "warn" });
          }
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Mute toggle failed", "error");
          this.emitRender();
        }
        return;
      }
      case "o": {
        const current = this.health?.mode ?? "auto";
        const next = cycleList(MODE_ORDER, current, 1);
        try {
          await this.client.setMode(next);
          await this.refresh({ notice: `Global mode → ${next}`, severity: "success" });
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Mode switch failed", "error");
          this.emitRender();
        }
        return;
      }
      case "P": {
        if (!this.currentPaneId) {
          this.setToast("Not running inside a Rex pane (REX_BLOCK unset)", "warn");
          this.emitRender();
          return;
        }
        const curPaneMode = this.health?.paneModes[this.currentPaneId];
        const cycle: Array<VoiceMode | undefined> = [undefined, "on", "off", "auto"];
        const next = cycleList(cycle, curPaneMode, 1);
        try {
          if (next === undefined) {
            await this.client.clearPaneMode(this.currentPaneId);
            await this.refresh({ notice: "Pane mode → inherit global", severity: "success" });
          } else {
            await this.client.setMode(next, this.currentPaneId);
            await this.refresh({ notice: `Pane mode → ${next}`, severity: "success" });
          }
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Pane mode switch failed", "error");
          this.emitRender();
        }
        return;
      }
      case "c": {
        try {
          const res = await this.client.catchup();
          await this.refresh({
            notice: `Catchup queued ${res.queued} clip${res.queued === 1 ? "" : "s"}`,
            severity: "success",
          });
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Catchup failed", "error");
          this.emitRender();
        }
        return;
      }
      case "b": {
        this.setToast("Generating briefing…", "info", 15_000);
        this.emitRender();
        try {
          const res = await this.client.briefing({ markHeard: true });
          const n = res.includedClipIds.length;
          await this.refresh({
            notice: n > 0 ? `Briefing queued (${n} ${n === 1 ? "clip" : "clips"})` : "No unheard clips",
            severity: n > 0 ? "success" : "info",
          });
        } catch (err) {
          this.setToast(err instanceof Error ? err.message : "Briefing failed", "error");
          this.emitRender();
        }
        return;
      }
      case "g": {
        const target =
          view.mode === "threads" ? view.threads[this.selectedIndex]?.latest : view.clips[this.selectedIndex];
        if (!target?.blockId) {
          this.setToast("No Rex pane associated with clip", "warn");
          this.emitRender();
          return;
        }
        try {
          this.focusPaneFn(target.blockId);
          this.setToast(`Focused pane ${target.blockId}`, "info");
        } catch {
          this.setToast("Failed to invoke rex focus", "error");
        }
        this.emitRender();
        return;
      }
      case "R": {
        await this.refreshSettingsResources();
        await this.refresh({ notice: "Refreshed", severity: "info" });
        return;
      }
      default:
        return;
    }
  }
}
