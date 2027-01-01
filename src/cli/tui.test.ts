import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AudioDeviceInfo } from "../audio/player.js";
import { defaultConfig } from "../config.js";
import type { VoiceDaemonClient } from "../daemon/client.js";
import { POCKET_TTS_VOICES } from "../daemon/web-ui.js";
import type {
  ClipRecord,
  ConfigUpdatePatch,
  CueRequest,
  DaemonHealth,
  DiscoveredModelInfo,
  PromptRecord,
  RexVoiceConfig,
  SpeakRequest,
} from "../types.js";
import {
  highlightRow,
  padAnsi,
  setNoColorOverride,
  SGR,
  stripAnsi,
  TERM,
  truncateAnsi,
  visibleWidth,
  wrapText,
} from "./tui/ansi.js";
import { renderTuiFrame, TuiController } from "./tui/controller.js";
import { KeyParser, parseKeyEvents, TextBuffer } from "./tui/input.js";
import { serializeFrame } from "./tui/screen.js";
import {
  getSettingsForCategory,
  SETTINGS_CATEGORIES,
} from "./tui/settings-schema.js";
import type { ModalState, SettingsCategoryId, TuiRenderState } from "./tui/types.js";

function makeHealth(overrides: Partial<DaemonHealth> = {}): DaemonHealth {
  return {
    ok: true,
    pid: 12345,
    uptimeMs: 60_000,
    mode: "auto",
    muted: false,
    paneModes: { "blk-1": "on" },
    queueLength: 0,
    unheardCount: 2,
    pendingPrompts: 0,
    tts: {
      backend: "pocket-tts",
      warm: true,
      rssBytes: 48 * 1024 * 1024,
      idleTimeoutMs: 180_000,
    },
    stt: {
      backend: "local-whisper",
      warm: false,
      idleTimeoutMs: 180_000,
    },
    rexSpeaker: {
      available: true,
      ready: true,
      streaming: false,
      playing: false,
    },
    desktopPresence: {
      available: true,
      active: true,
      screenLocked: false,
      onConsole: true,
      idleSeconds: 12,
      micInUse: false,
      reason: "active",
    },
    activeRoute: "local",
    dataDir: "/tmp/rex-voice-test",
    port: 47821,
    ...overrides,
  };
}

function makeClips(): ClipRecord[] {
  const now = Date.now();
  return [
    {
      id: "clip-1",
      createdAt: new Date(now - 35_000).toISOString(),
      agent: "claude",
      sessionId: "sess-1",
      blockId: "blk-1",
      cwd: "/Users/enkelm/Projects/oss/rex-voice",
      host: "odin-mac.local",
      voice: "alba",
      backend: "pocket-tts",
      text: "Refactored the TUI engine with zero-flicker synchronized output and categorized settings.",
      rawText:
        "Full raw markdown output with a very long URL https://example.com/very/long/path/that/must/hard/wrap/cleanly/without/overflowing and 日本語 characters 🚀.",
      durationMs: 4200,
      mimeType: "audio/wav",
      status: "unheard",
      sink: "local",
      source: "hook",
    },
    {
      id: "clip-2",
      createdAt: new Date(now - 180_000).toISOString(),
      agent: "codex",
      sessionId: "sess-2",
      blockId: "blk-2",
      cwd: "/Users/enkelm/Projects/oss/herdr",
      host: "studio.local",
      voice: "marius",
      backend: "pocket-tts",
      text: "All 42 unit tests passed after updating the layout compositor.",
      durationMs: 2800,
      mimeType: "audio/wav",
      status: "played",
      sink: "rex-speaker",
      source: "mcp",
    },
    {
      id: "clip-3",
      createdAt: new Date(now - 600_000).toISOString(),
      agent: "agy",
      sessionId: "sess-1",
      blockId: "blk-1",
      cwd: "/Users/enkelm/Projects/oss/rex-voice",
      host: "odin-mac.local",
      voice: "cosette",
      backend: "pocket-tts",
      text: "Build failed on typecheck: missing strict null check in render-modals.ts.",
      durationMs: 3100,
      mimeType: "audio/wav",
      status: "unheard",
      sink: "local",
      source: "hook",
    },
  ];
}

function makePrompt(): PromptRecord {
  const now = Date.now();
  return {
    id: "prompt-1",
    createdAt: new Date(now - 15_000).toISOString(),
    expiresAt: new Date(now + 105_000).toISOString(),
    question: "Deploy rex-voice v0.3.0 to production and restart the daemon across active hosts?",
    choices: ["Ship now", "Run smoke tests first", "Hold"],
    agent: "claude",
    status: "pending",
  };
}

function makeDevices(): AudioDeviceInfo[] {
  return [
    { id: 1, name: "MacBook Pro Speakers", isDefault: true },
    { id: 2, name: "AirPods Pro (Find My)", isDefault: false },
    { id: 3, name: "CalDigit TS4 Audio Out", isDefault: false },
  ];
}

function makeModels(): DiscoveredModelInfo[] {
  return [
    { id: "qwen3-8b-instruct", name: "Qwen3 8B", aliases: ["fast-summary"], status: "loaded" },
    { id: "llama-3.3-70b", name: "Llama 3.3 70B", ownedBy: "llama-swap" },
  ];
}

interface MockClientHarness {
  client: VoiceDaemonClient;
  config: RexVoiceConfig;
  health: DaemonHealth;
  patches: ConfigUpdatePatch[];
  speakCalls: SpeakRequest[];
  cueCalls: CueRequest[];
  promptResponses: Array<{ id: string; answer: string; by?: string }>;
  listModelsCalls: string[];
}

function createMockClient(initialConfig?: RexVoiceConfig): MockClientHarness {
  const cfg: RexVoiceConfig = initialConfig ?? defaultConfig("/tmp/rex-voice-test");
  const health = makeHealth({ mode: cfg.mode });
  const patches: ConfigUpdatePatch[] = [];
  const speakCalls: SpeakRequest[] = [];
  const cueCalls: CueRequest[] = [];
  const promptResponses: Array<{ id: string; answer: string; by?: string }> = [];
  const listModelsCalls: string[] = [];
  const clips = makeClips();
  const prompts = [makePrompt()];

  const mock = {
    baseUrl: "http://127.0.0.1:47821",
    dataDir: "/tmp/rex-voice-test",
    async health() {
      return { ...health };
    },
    async listClips() {
      return [...clips];
    },
    async listPrompts() {
      return [...prompts];
    },
    async getConfig() {
      return {
        ok: true,
        config: structuredClone(cfg),
        pocketVoices: [...POCKET_TTS_VOICES],
      };
    },
    async updateConfig(patch: ConfigUpdatePatch) {
      patches.push(patch);
      if (patch.mode) {
        cfg.mode = patch.mode;
        health.mode = patch.mode;
      }
      if (patch.audio) {
        Object.assign(cfg.audio, patch.audio);
      }
      if (patch.tts) {
        const { agentVoices, ...rest } = patch.tts;
        Object.assign(cfg.tts, rest);
        if (agentVoices) {
          cfg.tts.agentVoices = { ...cfg.tts.agentVoices, ...agentVoices };
        }
      }
      if (patch.stt) {
        Object.assign(cfg.stt, patch.stt);
      }
      if (patch.summarize) {
        Object.assign(cfg.summarize, patch.summarize);
      }
      if (patch.ntfy) {
        Object.assign(cfg.ntfy, patch.ntfy);
      }
      return { ok: true, config: structuredClone(cfg), health: { ...health } };
    },
    async listDevices() {
      return makeDevices();
    },
    async listModels(url?: string) {
      listModelsCalls.push(url ?? "");
      return { ok: true, url: url ?? "", models: makeModels() };
    },
    async speak(req: SpeakRequest) {
      speakCalls.push(req);
      return { clip: clips[0]!, audioUrl: "http://127.0.0.1:47821/clips/clip-1/audio" };
    },
    async playCue(req: CueRequest) {
      cueCalls.push(req);
      return { ok: true, cue: req.cue, played: true, sink: "local" as const };
    },
    async respondPrompt(id: string, answer: string, answeredBy?: string) {
      promptResponses.push({ id, answer, by: answeredBy });
      const p = prompts.find((x) => x.id === id) ?? prompts[0]!;
      return { ok: true, prompt: { ...p, status: "answered" as const, answer } };
    },
    async replay() {
      return { ok: true, clip: clips[0] };
    },
    async stop() {
      return { ok: true, stopped: true, cleared: 0 };
    },
    async mute() {
      health.muted = true;
      return { ok: true, muted: true };
    },
    async unmute() {
      health.muted = false;
      return { ok: true, muted: false };
    },
    async setMode(mode: DaemonHealth["mode"]) {
      health.mode = mode;
      cfg.mode = mode;
      return { ok: true, mode, paneModes: health.paneModes };
    },
    async clearPaneMode() {
      return { ok: true, mode: health.mode, paneModes: {} };
    },
    async catchup() {
      return { ok: true, queued: 2, clipIds: ["clip-1", "clip-3"] };
    },
    async briefing() {
      return { ok: true, includedClipIds: ["clip-1", "clip-3"], markedHeard: 2 };
    },
  };

  return {
    client: mock as unknown as VoiceDaemonClient,
    config: cfg,
    health,
    patches,
    speakCalls,
    cueCalls,
    promptResponses,
    listModelsCalls,
  };
}

function makeBaseRenderState(overrides: Partial<TuiRenderState> = {}): TuiRenderState {
  const cfg = defaultConfig("/tmp/rex-voice-test");
  cfg.summarize.url = "http://127.0.0.1:8000/v1";
  cfg.summarize.model = "fast-summary";
  cfg.ntfy.enabled = true;
  cfg.ntfy.topic = "rex-voice-alerts";
  return {
    cols: 80,
    rows: 24,
    activeTab: "inbox",
    inboxView: "timeline",
    activeThreadKey: null,
    allClips: makeClips(),
    pendingPrompts: [],
    health: makeHealth(),
    config: cfg,
    devices: makeDevices(),
    models: makeModels(),
    pocketVoices: [...POCKET_TTS_VOICES],
    sseConnected: true,
    currentPaneId: "blk-1",
    filterHost: "",
    filterProject: "",
    filterAgent: "",
    filterUnheardOnly: false,
    searchQuery: "",
    searchInputActive: false,
    searchBuffer: new TextBuffer(""),
    showRawText: false,
    selectedIndex: 0,
    scrollOffset: 0,
    settingsCategory: "routing",
    settingsIndexByCategory: { routing: 0, tts: 0, stt: 0, summarizer: 0, ntfy: 0 },
    settingsScrollByCategory: { routing: 0, tts: 0, stt: 0, summarizer: 0, ntfy: 0 },
    toast: null,
    modal: null,
    ...overrides,
  };
}

describe("tui/ansi primitives", () => {
  it("measures ANSI, UI glyphs, combining marks, CJK, and emoji widths accurately", () => {
    assert.equal(visibleWidth("hello"), 5);
    assert.equal(visibleWidth("\x1b[1;36mhello\x1b[0m"), 5);
    assert.equal(visibleWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 4);
    // UI glyphs must be single-cell width
    assert.equal(visibleWidth("▌●○✓✗▶◷▸▾╭─╮│╰╯━"), 16);
    // Combining acute accent adds zero width
    assert.equal(visibleWidth("e\u0301"), 1);
    // Wide CJK & emoji
    assert.equal(visibleWidth("日本"), 4);
    assert.equal(visibleWidth("🚀"), 2);
  });

  it("truncates and pads ANSI strings without exceeding width", () => {
    const styled = `${SGR.cyan}hello world wide 日本語 text${SGR.reset}`;
    for (const w of [1, 4, 8, 12, 16, 25]) {
      const t = truncateAnsi(styled, w);
      assert.ok(visibleWidth(t) <= w, `truncateAnsi width ${visibleWidth(t)} > ${w}`);
      const p = padAnsi(styled, w);
      assert.equal(visibleWidth(p), w, `padAnsi width ${visibleWidth(p)} !== ${w}`);
    }
  });

  it("wraps paragraphs and hard-breaks long URLs within width", () => {
    const text =
      "Check https://example.com/extremely/long/unbreakable/url/segment/for/testing right now.";
    const lines = wrapText(text, 24, 3);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 24, `wrapped line overflowed: "${line}"`);
    }
  });

  it("preserves semantic foreground colors in highlightRow and respects NO_COLOR", () => {
    setNoColorOverride(false);
    const colored = `${SGR.yellow}●${SGR.reset} ${SGR.cyan}claude${SGR.reset} summary`;
    const row = highlightRow(colored, 30, { selected: true });
    assert.equal(visibleWidth(row), 30);
    assert.ok(!row.includes("\x1b[7m"), "selected row should not use harsh ANSI inverse");
    assert.ok(row.includes("▌"), "selected row should include left accent bar");
    assert.ok(row.includes("\x1b[36m"), "selected row should preserve cyan foreground");

    setNoColorOverride(true);
    try {
      const plainRow = highlightRow("● claude summary", 30, { selected: true });
      assert.equal(stripAnsi(plainRow), plainRow);
      assert.equal(visibleWidth(plainRow), 30);
      assert.ok(plainRow.startsWith("▌"));
    } finally {
      setNoColorOverride(undefined);
    }
  });
});

describe("tui/input tokenizer & TextBuffer", () => {
  it("parses arrows, nav keys, Shift+Tab, batched chunks, and ignores mouse sequences", () => {
    const batched = parseKeyEvents("\x1b[A\x1b[B\x1b[C\x1b[D\x1b[Z\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[3~");
    assert.deepEqual(
      batched.map((e) => e.name),
      ["up", "down", "right", "left", "backtab", "pageup", "pagedown", "home", "end", "delete"],
    );

    const withMouse = parseKeyEvents("\x1b[<0;12;4M\x1b[<64;10;5mjj\x1b[M !#k");
    assert.deepEqual(
      withMouse.map((e) => `${e.name}:${e.char ?? ""}`),
      ["char:j", "char:j", "char:k"],
    );

    const standaloneEsc = parseKeyEvents("\x1b");
    assert.deepEqual(
      standaloneEsc.map((e) => e.name),
      ["escape"],
    );

    const ctrl = parseKeyEvents("\x01\x03\x05\x15\x17");
    assert.deepEqual(
      ctrl.map((e) => `${e.name}:${e.char}`),
      ["ctrl:a", "ctrl:c", "ctrl:e", "ctrl:u", "ctrl:w"],
    );
  });

  it("handles bracketed paste including chunk boundaries and UTF-8", () => {
    const parser = new KeyParser();
    const first = parser.feed("\x1b[200~https://ntfy.sh/");
    assert.equal(first.length, 0);
    const second = parser.feed("my-topic-🚀\x1b[201~\r");
    assert.equal(second.length, 2);
    assert.equal(second[0]?.name, "paste");
    assert.equal(second[0]?.text, "https://ntfy.sh/my-topic-🚀");
    assert.equal(second[1]?.name, "enter");
  });

  it("supports full cursor movement, editing shortcuts, paste, and bounded slice rendering", () => {
    const buf = new TextBuffer("hello world");
    assert.equal(buf.cursor, 11);

    // Move Home, move right 5, insert " brave"
    buf.handleKey({ name: "home", raw: "\x1b[H" });
    assert.equal(buf.cursor, 0);
    for (let i = 0; i < 5; i += 1) buf.handleKey({ name: "right", raw: "\x1b[C" });
    buf.handleKey({ name: "paste", text: " brave", raw: " brave" });
    assert.equal(buf.value, "hello brave world");

    // Ctrl+E -> End, Ctrl+W -> delete "world"
    buf.handleKey({ name: "ctrl", char: "e", ctrl: true, raw: "\x05" });
    buf.handleKey({ name: "ctrl", char: "w", ctrl: true, raw: "\x17" });
    assert.equal(buf.value, "hello brave ");

    // Delete forward at home
    buf.handleKey({ name: "ctrl", char: "a", ctrl: true, raw: "\x01" });
    buf.handleKey({ name: "delete", raw: "\x1b[3~" });
    assert.equal(buf.value, "ello brave ");

    // Long URL horizontal slice always stays within requested width
    buf.setValue("http://127.0.0.1:8000/v1/chat/completions/really-long-endpoint", true);
    for (const w of [8, 12, 20, 32]) {
      const slice = buf.renderSlice(w, { focused: true });
      assert.ok(visibleWidth(slice) <= w, `TextBuffer slice overflowed width ${w}`);
    }
  });
});

describe("tui layout invariant matrix", () => {
  const viewports: ReadonlyArray<[number, number]> = [
    [60, 18],
    [80, 24],
    [100, 30],
    [140, 40],
  ];

  const assertFrameInvariants = (label: string, state: TuiRenderState) => {
    const lines = renderTuiFrame(state);
    assert.equal(
      lines.length,
      state.rows,
      `${label} (${state.cols}x${state.rows}): expected ${state.rows} rows, got ${lines.length}`,
    );
    for (let i = 0; i < lines.length; i += 1) {
      const w = visibleWidth(lines[i]!);
      assert.ok(
        w <= state.cols,
        `${label} (${state.cols}x${state.rows}) line ${i} width ${w} > ${state.cols}: "${stripAnsi(lines[i]!)}"`,
      );
    }

    const payload = serializeFrame(lines, state.cols, state.rows);
    assert.ok(payload.startsWith(`${TERM.syncStart}${TERM.home}`), `${label}: must use sync output + home`);
    assert.ok(payload.endsWith(TERM.syncEnd), `${label}: must close sync output`);
    assert.ok(!payload.includes("\x1b[2J"), `${label}: must never emit full-screen clear`);
    assert.ok(!payload.endsWith("\n"), `${label}: must not emit trailing newline`);
  };

  for (const [cols, rows] of viewports) {
    it(`maintains exact rows & width invariants at ${cols}x${rows} across all views and modals`, () => {
      // 1. Inbox timeline
      assertFrameInvariants(
        "inbox-timeline",
        makeBaseRenderState({
          cols,
          rows,
          toast: { message: "Replaying clip-1 from claude", severity: "success", expiresAt: Date.now() + 5000 },
        }),
      );

      // 2. Inbox threads
      assertFrameInvariants(
        "inbox-threads",
        makeBaseRenderState({ cols, rows, inboxView: "threads" }),
      );

      // 3. Inbox empty
      assertFrameInvariants(
        "inbox-empty",
        makeBaseRenderState({ cols, rows, allClips: [] }),
      );

      // 4. Inbox with pending prompt alert banner & live search
      assertFrameInvariants(
        "inbox-prompt-banner",
        makeBaseRenderState({
          cols,
          rows,
          pendingPrompts: [makePrompt()],
          searchInputActive: true,
          searchBuffer: new TextBuffer("synchronized"),
        }),
      );

      // 5. Settings across all 5 categories
      for (const cat of SETTINGS_CATEGORIES) {
        const state = makeBaseRenderState({
          cols,
          rows,
          activeTab: "settings",
          settingsCategory: cat.id,
        });
        assertFrameInvariants(`settings-${cat.id}`, state);
        const frameText = renderTuiFrame(state).map(stripAnsi).join("\n");
        if (cols >= 88) {
          assert.ok(frameText.includes("SECTIONS"), `wide ${cols}x${rows} should render left category rail`);
        }
      }

      // 6. Picker modal
      const pickerModal: ModalState = {
        kind: "picker",
        settingId: "preferDevice",
        title: "Local Output Device",
        options: [
          { value: "", label: "System Default", detail: "Follow active macOS output" },
          { value: "AirPods Pro (Find My)", label: "AirPods Pro (Find My)", badge: "default" },
          { value: "CalDigit TS4 Audio Out", label: "CalDigit TS4 Audio Out" },
        ],
        currentValue: "",
        selectedIndex: 1,
        scrollOffset: 0,
        filter: new TextBuffer("air"),
        onSelect: async () => {},
      };
      assertFrameInvariants(
        "modal-picker",
        makeBaseRenderState({ cols, rows, activeTab: "settings", modal: pickerModal }),
      );

      // 7. Text input modal (with validation error)
      const textModal: ModalState = {
        kind: "text",
        settingId: "summarizeUrl",
        title: "Summarizer Endpoint",
        description: "OpenAI-compatible chat completions base URL.",
        placeholder: "http://127.0.0.1:8000/v1",
        buffer: new TextBuffer("not-a-valid-url"),
        error: "Enter a valid URL (e.g. http://127.0.0.1:8000/v1)",
        onCommit: async () => {},
      };
      assertFrameInvariants(
        "modal-text",
        makeBaseRenderState({ cols, rows, activeTab: "settings", modal: textModal }),
      );

      // 8. Prompt reply modal
      const promptModal: ModalState = {
        kind: "prompt",
        prompt: makePrompt(),
        buffer: new TextBuffer(""),
        submitting: false,
      };
      assertFrameInvariants(
        "modal-prompt",
        makeBaseRenderState({ cols, rows, pendingPrompts: [makePrompt()], modal: promptModal }),
      );

      // 9. Help modal
      const helpModal: ModalState = { kind: "help", scrollOffset: 0 };
      assertFrameInvariants(
        "modal-help",
        makeBaseRenderState({ cols, rows, modal: helpModal }),
      );
    });
  }
});

describe("tui settings schema, dimming, key interaction & mock client dispatch", () => {
  it("dims dependent settings with clear inactive reasons when prerequisites are off", () => {
    const cfg = defaultConfig("/tmp/rex-voice-test");
    cfg.mode = "on";
    cfg.audio.duckOtherAudio = false;
    cfg.audio.subagentMode = "suppress";
    cfg.stt.backend = "local-whisper";
    cfg.summarize.model = "";
    cfg.ntfy.enabled = false;

    const ctx = {
      config: cfg,
      health: makeHealth({ mode: "on" }),
      devices: makeDevices(),
      models: makeModels(),
      pocketVoices: [...POCKET_TTS_VOICES],
    };

    const byId = (cat: SettingsCategoryId, id: string) => {
      const item = getSettingsForCategory(cat, ctx).find((x) => x.id === id);
      assert.ok(item, `Missing setting ${cat}.${id}`);
      return item;
    };

    assert.equal(byId("routing", "desktopPresenceInAuto").isDimmed?.(ctx), true);
    assert.ok(byId("routing", "desktopPresenceInAuto").inactiveReason?.(ctx));
    assert.equal(byId("routing", "desktopIdleThresholdSec").isDimmed?.(ctx), true);
    assert.equal(byId("routing", "suppressDuringMicUse").isDimmed?.(ctx), true);
    assert.equal(byId("routing", "duckLevel").isDimmed?.(ctx), true);
    assert.equal(byId("routing", "subagentCue").isDimmed?.(ctx), true);
    assert.equal(byId("stt", "sttHttpUrl").isDimmed?.(ctx), true);
    assert.equal(byId("stt", "sttHttpModel").isDimmed?.(ctx), true);
    assert.equal(byId("summarizer", "summarizeTimeoutMs").isDimmed?.(ctx), true);
    assert.equal(byId("ntfy", "ntfyTopic").isDimmed?.(ctx), true);
    assert.equal(byId("ntfy", "ntfyServerUrl").isDimmed?.(ctx), true);

    // Flip prerequisites ON and verify dimming clears
    cfg.mode = "auto";
    cfg.audio.desktopPresenceInAuto = true;
    cfg.audio.duckOtherAudio = true;
    cfg.audio.subagentMode = "cue";
    cfg.stt.backend = "http";
    cfg.summarize.model = "fast-summary";
    cfg.ntfy.enabled = true;
    ctx.health = makeHealth({ mode: "auto" });

    assert.equal(byId("routing", "desktopIdleThresholdSec").isDimmed?.(ctx), false);
    assert.equal(byId("routing", "duckLevel").isDimmed?.(ctx), false);
    assert.equal(byId("routing", "subagentCue").isDimmed?.(ctx), false);
    assert.equal(byId("stt", "sttHttpUrl").isDimmed?.(ctx), false);
    assert.equal(byId("summarizer", "summarizeTimeoutMs").isDimmed?.(ctx), false);
    assert.equal(byId("ntfy", "ntfyTopic").isDimmed?.(ctx), false);
  });

  it("never quits on Esc and only quits on q or Ctrl+C", async () => {
    const harness = createMockClient();
    let quitCount = 0;
    const ctrl = new TuiController({
      client: harness.client,
      onQuit: () => {
        quitCount += 1;
      },
    });
    await ctrl.refresh();

    // Esc in Inbox does nothing (does not quit)
    await ctrl.handleKey({ name: "escape", raw: "\x1b" });
    assert.equal(quitCount, 0);

    // Open Help with ?, Esc closes help without quitting
    await ctrl.handleKey({ name: "char", char: "?", raw: "?" });
    assert.equal(ctrl.modal?.kind, "help");
    await ctrl.handleKey({ name: "escape", raw: "\x1b" });
    assert.equal(ctrl.modal, null);
    assert.equal(quitCount, 0);

    // Switch to Settings, Esc does not quit
    await ctrl.handleKey({ name: "char", char: "2", raw: "2" });
    assert.equal(ctrl.activeTab, "settings");
    await ctrl.handleKey({ name: "escape", raw: "\x1b" });
    assert.equal(quitCount, 0);

    // q quits
    await ctrl.handleKey({ name: "char", char: "q", raw: "q" });
    assert.equal(quitCount, 1);
    ctrl.dispose();
  });

  it("navigates categories, opens picker & text modals, patches config, and runs context-aware previews", async () => {
    const harness = createMockClient();
    let nowMs = 1_000_000;
    const ctrl = new TuiController({
      client: harness.client,
      now: () => nowMs,
    });
    await ctrl.refresh();

    // Go to Settings (2) -> starts on Routing
    await ctrl.handleKey({ name: "char", char: "2", raw: "2" });
    assert.equal(ctrl.activeTab, "settings");
    assert.equal(ctrl.settingsCategory, "routing");

    // Jump to Subagent Cue Earcon (End) and press T -> calls playCue!
    await ctrl.handleKey({ name: "end", raw: "\x1b[F" });
    await ctrl.handleKey({ name: "char", char: "T", raw: "T" });
    assert.equal(harness.cueCalls.length, 1);
    assert.equal(harness.cueCalls[0]?.cue, "done");
    assert.equal(harness.cueCalls[0]?.forcePlay, true);

    // Switch category with ] to Voices & TTS
    await ctrl.handleKey({ name: "char", char: "]", raw: "]" });
    assert.equal(ctrl.settingsCategory, "tts");

    // Move down to Voice — codex (index 0: engine, 1: idle, 2: agy, 3: claude, 4: codex)
    for (let i = 0; i < 4; i += 1) {
      await ctrl.handleKey({ name: "down", raw: "\x1b[B" });
    }
    // Press T -> previews codex specifically!
    await ctrl.handleKey({ name: "char", char: "T", raw: "T" });
    assert.equal(harness.speakCalls.length, 1);
    assert.equal(harness.speakCalls[0]?.agent, "codex");
    assert.equal(harness.speakCalls[0]?.voice, "marius");

    // Press Enter -> opens Picker modal for codex voice, filter "jav", select "javert"
    const getModal = (): ModalState => ctrl.modal;
    await ctrl.handleKey({ name: "enter", raw: "\r" });
    assert.equal(getModal()?.kind, "picker");
    for (const ev of parseKeyEvents("jav")) {
      await ctrl.handleKey(ev);
    }
    await ctrl.handleKey({ name: "enter", raw: "\r" });
    assert.equal(getModal(), null);
    assert.equal(harness.config.tts.agentVoices.codex, "javert");

    // Switch to Summarizer (]] from tts -> stt -> summarizer)
    await ctrl.handleKey({ name: "char", char: "]", raw: "]" });
    await ctrl.handleKey({ name: "char", char: "]", raw: "]" });
    assert.equal(ctrl.settingsCategory, "summarizer");

    // Move down to Summarizer Endpoint -> Enter -> validate invalid URL -> fix -> commit
    await ctrl.handleKey({ name: "down", raw: "\x1b[B" });
    await ctrl.handleKey({ name: "enter", raw: "\r" });
    assert.equal(getModal()?.kind, "text");

    // Clear with Ctrl+U and enter invalid URL
    await ctrl.handleKey({ name: "ctrl", char: "u", ctrl: true, raw: "\x15" });
    for (const ev of parseKeyEvents("ftp://invalid")) await ctrl.handleKey(ev);
    await ctrl.handleKey({ name: "enter", raw: "\r" });
    const errModal = getModal();
    assert.equal(errModal?.kind, "text");
    assert.ok(errModal?.kind === "text" && errModal.error, "invalid URL should keep text modal open with error");

    // Replace with valid URL via Ctrl+U + paste
    await ctrl.handleKey({ name: "ctrl", char: "u", ctrl: true, raw: "\x15" });
    await ctrl.handleKey({ name: "paste", text: "http://127.0.0.1:9000/v1", raw: "" });
    const beforeRefresh = harness.listModelsCalls.length;
    await ctrl.handleKey({ name: "enter", raw: "\r" });
    assert.equal(getModal(), null);
    assert.equal(harness.config.summarize.url, "http://127.0.0.1:9000/v1");
    assert.ok(harness.listModelsCalls.length > beforeRefresh, "saving endpoint should refresh models");

    // Prompt reply modal (A) + quick pick 1
    await ctrl.handleKey({ name: "char", char: "A", raw: "A" });
    assert.equal(getModal()?.kind, "prompt");
    await ctrl.handleKey({ name: "char", char: "1", raw: "1" });
    assert.equal(getModal(), null);
    assert.equal(harness.promptResponses.length, 1);
    assert.equal(harness.promptResponses[0]?.answer, "Ship now");

    // Toast auto-expires cleanly when clock advances
    assert.ok(ctrl.toast !== null);
    nowMs += 10_000;
    ctrl.clearExpiredToast();
    assert.equal(ctrl.toast, null);
    ctrl.dispose();
  });
});
