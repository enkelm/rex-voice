export const POCKET_TTS_VOICES: readonly string[] = [
  "alba",
  "marius",
  "javert",
  "jean",
  "fantine",
  "cosette",
  "eponine",
  "azelma",
];

export function renderVoiceWebUiHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0e13" />
  <title>rex-voice · Voice Inbox & Settings</title>
  <style>
    :root {
      --bg: #0b0e13;
      --surface: #121720;
      --surface-2: #181f2c;
      --border: #263042;
      --border-strong: #36455e;
      --text: #e7edf6;
      --muted: #8b99b0;
      --accent: #60a5fa;
      --accent-soft: rgba(96, 165, 250, 0.14);
      --green: #34d399;
      --green-soft: rgba(52, 211, 153, 0.14);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.14);
      --red: #f87171;
      --red-soft: rgba(248, 113, 113, 0.14);
      --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      -webkit-font-smoothing: antialiased;
    }
    .shell {
      max-width: 920px;
      margin: 0 auto;
      padding: env(safe-area-inset-top, 10px) 14px calc(env(safe-area-inset-bottom, 16px) + 28px);
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(11, 14, 19, 0.92);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      margin: 0 -14px 14px;
      padding: 12px 14px 10px;
    }
    .topbar-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.02em;
      font-family: var(--mono);
    }
    .route-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--mono);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
    }
    .route-pill .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--muted);
    }
    .route-pill.local { color: var(--green); border-color: rgba(52, 211, 153, 0.35); background: var(--green-soft); }
    .route-pill.local .dot { background: var(--green); }
    .route-pill.rex-speaker { color: var(--accent); border-color: rgba(96, 165, 250, 0.35); background: var(--accent-soft); }
    .route-pill.rex-speaker .dot { background: var(--accent); }
    .route-pill.ntfy { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); background: var(--amber-soft); }
    .route-pill.ntfy .dot { background: var(--amber); }
    .route-pill.silent { color: var(--red); border-color: rgba(248, 113, 113, 0.35); background: var(--red-soft); }
    .route-pill.silent .dot { background: var(--red); }

    .mode-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 10px;
      justify-content: space-between;
    }
    .seg {
      display: inline-flex;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 2px;
      gap: 2px;
    }
    .seg button {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 6px 11px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .seg button.active {
      background: var(--accent-soft);
      color: var(--accent);
    }
    button, select, input, textarea {
      font-family: inherit;
      color: var(--text);
    }
    .btn {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 6px 11px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
      -webkit-tap-highlight-color: transparent;
    }
    .btn:hover { border-color: var(--border-strong); background: var(--surface-2); }
    .btn:active { opacity: 0.8; }
    .btn.primary { border-color: rgba(96, 165, 250, 0.5); color: var(--accent); }
    .btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); }
    .btn.danger { border-color: rgba(248, 113, 113, 0.45); color: var(--red); background: var(--red-soft); }
    .btn.small { padding: 4px 9px; font-size: 11px; border-radius: 7px; }

    .status-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 7px;
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }

    .filters {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-bottom: 14px;
      padding: 10px 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .filter-row {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      align-items: center;
    }
    .search-input {
      flex: 1;
      min-width: 180px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 13px;
      outline: none;
    }
    .search-input:focus { border-color: var(--accent); }
    .chip-select {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 9px;
      font-size: 12px;
      font-family: var(--mono);
    }

    .list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
    }
    .card.unheard { border-left: 3px solid var(--amber); }
    .card.playing { border-color: var(--green); box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.25); }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .chips {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .chip {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .chip.agent { color: var(--accent); border-color: rgba(96, 165, 250, 0.35); background: var(--accent-soft); font-weight: 600; }
    .chip.project { color: var(--text); }
    .chip.status-unheard { color: var(--amber); border-color: rgba(245, 158, 11, 0.4); background: var(--amber-soft); }
    .chip.status-playing { color: var(--green); border-color: rgba(52, 211, 153, 0.4); background: var(--green-soft); }
    .chip.status-failed { color: var(--red); border-color: rgba(248, 113, 113, 0.4); background: var(--red-soft); }
    .time-meta {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
    }
    .clip-text {
      margin: 0 0 10px;
      font-size: 14px;
      line-height: 1.5;
      white-space: pre-wrap;
    }
    .raw-box {
      margin: 8px 0 10px;
      padding: 9px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      font-size: 12px;
      line-height: 1.45;
      color: var(--muted);
      white-space: pre-wrap;
      max-height: 220px;
      overflow: auto;
    }
    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .thread-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
    }
    .thread-head {
      padding: 12px 14px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      cursor: pointer;
    }
    .thread-head:hover { background: var(--surface-2); }
    .thread-body {
      border-top: 1px solid var(--border);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: rgba(11, 14, 19, 0.45);
    }

    .settings-grid {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    .panel h2 {
      margin: 0 0 4px;
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .panel .sub {
      margin: 0 0 12px;
      font-size: 12px;
      color: var(--muted);
    }
    .field-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .field label {
      font-size: 11px;
      font-weight: 600;
      color: var(--muted);
      font-family: var(--mono);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .field input, .field select, .field textarea {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13px;
      outline: none;
      width: 100%;
    }
    .field input:focus, .field select:focus, .field textarea:focus {
      border-color: var(--accent);
    }
    .field textarea {
      min-height: 92px;
      resize: vertical;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.4;
    }
    .toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      font-size: 13px;
    }
    .toggle-row input[type="checkbox"] {
      width: 18px;
      height: 18px;
      accent-color: var(--accent);
    }
    .settings-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-top: 6px;
    }
    .toast {
      font-size: 12px;
      font-family: var(--mono);
      color: var(--green);
    }
    .toast.err { color: var(--red); }
    .empty {
      text-align: center;
      color: var(--muted);
      padding: 40px 14px;
      font-size: 13px;
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: 12px;
    }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="topbar-row">
        <div class="brand">
          <h1>rex-voice</h1>
          <span id="routePill" class="route-pill"><span class="dot"></span><span id="routeText">Loading…</span></span>
        </div>
        <div class="seg" role="tablist">
          <button id="tabInbox" class="active" role="tab">Inbox</button>
          <button id="tabSettings" role="tab">Settings</button>
        </div>
      </div>

      <div class="mode-bar">
        <div class="seg" id="modeSeg" aria-label="Voice routing mode">
          <button data-mode="auto">Auto</button>
          <button data-mode="on">Local</button>
          <button data-mode="off">Off</button>
        </div>
        <div class="actions">
          <button id="muteBtn" class="btn">Mute</button>
          <button id="catchupBtn" class="btn">Catchup</button>
          <button id="stopBtn" class="btn">Stop</button>
          <button id="refreshBtn" class="btn">Refresh</button>
        </div>
      </div>

      <div class="status-sub" id="statusSub">Connecting to daemon…</div>
    </header>

    <section id="inboxView">
      <div class="filters">
        <div class="filter-row">
          <input id="searchInput" class="search-input" type="search" placeholder="Search clips, projects, agents, hosts…" />
          <div class="seg">
            <button id="viewTimeline" class="active">Timeline</button>
            <button id="viewThreads">Threads</button>
          </div>
        </div>
        <div class="filter-row">
          <select id="filterHost" class="chip-select"><option value="">Host: all</option></select>
          <select id="filterProject" class="chip-select"><option value="">Project: all</option></select>
          <select id="filterAgent" class="chip-select"><option value="">Agent: all</option></select>
          <select id="filterStatus" class="chip-select">
            <option value="">Status: all</option>
            <option value="unheard">Unheard</option>
            <option value="played">Played</option>
            <option value="failed">Failed</option>
          </select>
          <button id="clearFiltersBtn" class="btn small hidden">Reset</button>
        </div>
      </div>

      <main class="list" id="clipList">
        <div class="empty">Loading clips…</div>
      </main>
    </section>

    <section id="settingsView" class="settings-grid hidden">
      <div class="panel">
        <h2>Routing &amp; Presence</h2>
        <p class="sub">In Auto mode, Rex Speaker streaming wins (mobile), an unlocked active Mac plays locally, and locked/idle falls back to ntfy.</p>
        <div class="field-grid">
          <div class="field">
            <label for="cfgDevice">Local Output Device</label>
            <select id="cfgDevice"><option value="">System Default</option></select>
          </div>
          <div class="field">
            <label for="cfgIdleSec">Desktop Idle Threshold</label>
            <select id="cfgIdleSec">
              <option value="120">2 minutes</option>
              <option value="300">5 minutes</option>
              <option value="600">10 minutes</option>
              <option value="900">15 minutes</option>
              <option value="1800">30 minutes</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgAnnounce">Announce Agent &amp; Project</label>
            <select id="cfgAnnounce">
              <option value="on-change">When source changes</option>
              <option value="always">Always</option>
              <option value="never">Never</option>
            </select>
          </div>
        </div>
        <div style="margin-top: 10px; display: flex; flex-direction: column; gap: 8px;">
          <label class="toggle-row">
            <span>Auto desktop presence detection (macOS)</span>
            <input id="cfgPresence" type="checkbox" />
          </label>
          <label class="toggle-row">
            <span>Auto-catchup unheard clips when Rex Speaker reconnects</span>
            <input id="cfgReconnectCatchup" type="checkbox" />
          </label>
        </div>
      </div>

      <div class="panel">
        <h2>Text-to-Speech (TTS)</h2>
        <p class="sub">Choose the TTS engine, idle memory unload window, and distinct voices per coding agent.</p>
        <div class="field-grid">
          <div class="field">
            <label for="cfgTtsBackend">TTS Backend</label>
            <select id="cfgTtsBackend">
              <option value="auto">Auto (Pocket TTS → HTTP → say)</option>
              <option value="pocket-tts">Pocket TTS (local neural)</option>
              <option value="http">OpenAI HTTP TTS</option>
              <option value="say">macOS say</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgTtsIdle">Idle Unload Timeout</label>
            <select id="cfgTtsIdle">
              <option value="60000">1 minute</option>
              <option value="180000">3 minutes</option>
              <option value="300000">5 minutes</option>
              <option value="600000">10 minutes</option>
              <option value="0">Never unload</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgTtsHttpUrl">HTTP TTS URL (optional)</label>
            <input id="cfgTtsHttpUrl" type="url" placeholder="http://127.0.0.1:8880" />
          </div>
          <div class="field">
            <label for="cfgTtsHttpModel">HTTP TTS Model</label>
            <input id="cfgTtsHttpModel" type="text" placeholder="kokoro" />
          </div>
        </div>
        <div class="field-grid" style="margin-top: 10px;" id="agentVoicesGrid"></div>
      </div>

      <div class="panel">
        <h2>Voice-Memo Summarizer (LLM)</h2>
        <p class="sub">Rewrites technical replies into natural voice memos without reading out filenames, IDs, or code. Models load live from llama-swap / OpenAI endpoints.</p>
        <div class="field-grid">
          <div class="field">
            <label for="cfgSumUrl">LLM Endpoint URL</label>
            <input id="cfgSumUrl" type="url" placeholder="http://127.0.0.1:8000/v1" />
          </div>
          <div class="field">
            <label for="cfgSumModel">Summarizer Model</label>
            <select id="cfgSumModel"><option value="">Off (deterministic regex only)</option></select>
          </div>
          <div class="field">
            <label for="cfgSumTimeout">Timeout</label>
            <select id="cfgSumTimeout">
              <option value="4000">4 seconds</option>
              <option value="8000">8 seconds</option>
              <option value="12000">12 seconds</option>
              <option value="20000">20 seconds</option>
            </select>
          </div>
        </div>
        <div class="actions" style="margin-top: 10px;">
          <button id="refreshModelsBtn" class="btn small">Refresh models from server</button>
          <span id="modelsStatus" class="time-meta"></span>
        </div>
        <div class="field" style="margin-top: 10px;">
          <label for="cfgSumPrompt">Custom Voice-Memo Prompt (leave blank for default)</label>
          <textarea id="cfgSumPrompt" placeholder="Leave empty to use the built-in few-shot voice memo prompt…"></textarea>
        </div>
      </div>

      <div class="panel">
        <h2>Mobile Push Alerts (ntfy)</h2>
        <p class="sub">Used when you are away from your Mac and Rex Speaker is not streaming.</p>
        <label class="toggle-row" style="margin-bottom: 10px;">
          <span>Enable ntfy push alerts</span>
          <input id="cfgNtfyEnabled" type="checkbox" />
        </label>
        <div class="field-grid">
          <div class="field">
            <label for="cfgNtfyServer">Server URL</label>
            <input id="cfgNtfyServer" type="url" placeholder="https://ntfy.sh" />
          </div>
          <div class="field">
            <label for="cfgNtfyTopic">Topic</label>
            <input id="cfgNtfyTopic" type="text" placeholder="my-private-topic" />
          </div>
          <div class="field">
            <label for="cfgNtfyPriority">Priority</label>
            <select id="cfgNtfyPriority">
              <option value="high">high</option>
              <option value="urgent">urgent</option>
              <option value="default">default</option>
              <option value="low">low</option>
            </select>
          </div>
        </div>
      </div>

      <div class="settings-footer">
        <div class="actions">
          <button id="saveSettingsBtn" class="btn primary">Save Settings</button>
          <button id="testVoiceBtn" class="btn">Test Voice Locally</button>
        </div>
        <span id="settingsToast" class="toast"></span>
      </div>
    </section>
  </div>

  <audio id="player" preload="none"></audio>

  <script>
    const player = document.getElementById("player");
    const routePill = document.getElementById("routePill");
    const routeText = document.getElementById("routeText");
    const statusSub = document.getElementById("statusSub");
    const clipList = document.getElementById("clipList");
    const tabInbox = document.getElementById("tabInbox");
    const tabSettings = document.getElementById("tabSettings");
    const inboxView = document.getElementById("inboxView");
    const settingsView = document.getElementById("settingsView");
    const modeSeg = document.getElementById("modeSeg");
    const muteBtn = document.getElementById("muteBtn");
    const catchupBtn = document.getElementById("catchupBtn");
    const stopBtn = document.getElementById("stopBtn");
    const refreshBtn = document.getElementById("refreshBtn");

    const searchInput = document.getElementById("searchInput");
    const viewTimeline = document.getElementById("viewTimeline");
    const viewThreads = document.getElementById("viewThreads");
    const filterHost = document.getElementById("filterHost");
    const filterProject = document.getElementById("filterProject");
    const filterAgent = document.getElementById("filterAgent");
    const filterStatus = document.getElementById("filterStatus");
    const clearFiltersBtn = document.getElementById("clearFiltersBtn");

    const cfgDevice = document.getElementById("cfgDevice");
    const cfgIdleSec = document.getElementById("cfgIdleSec");
    const cfgAnnounce = document.getElementById("cfgAnnounce");
    const cfgPresence = document.getElementById("cfgPresence");
    const cfgReconnectCatchup = document.getElementById("cfgReconnectCatchup");
    const cfgTtsBackend = document.getElementById("cfgTtsBackend");
    const cfgTtsIdle = document.getElementById("cfgTtsIdle");
    const cfgTtsHttpUrl = document.getElementById("cfgTtsHttpUrl");
    const cfgTtsHttpModel = document.getElementById("cfgTtsHttpModel");
    const agentVoicesGrid = document.getElementById("agentVoicesGrid");
    const cfgSumUrl = document.getElementById("cfgSumUrl");
    const cfgSumModel = document.getElementById("cfgSumModel");
    const cfgSumTimeout = document.getElementById("cfgSumTimeout");
    const cfgSumPrompt = document.getElementById("cfgSumPrompt");
    const refreshModelsBtn = document.getElementById("refreshModelsBtn");
    const modelsStatus = document.getElementById("modelsStatus");
    const cfgNtfyEnabled = document.getElementById("cfgNtfyEnabled");
    const cfgNtfyServer = document.getElementById("cfgNtfyServer");
    const cfgNtfyTopic = document.getElementById("cfgNtfyTopic");
    const cfgNtfyPriority = document.getElementById("cfgNtfyPriority");
    const saveSettingsBtn = document.getElementById("saveSettingsBtn");
    const testVoiceBtn = document.getElementById("testVoiceBtn");
    const settingsToast = document.getElementById("settingsToast");

    let activeTab = "inbox";
    let viewMode = "timeline";
    let currentHealth = null;
    let currentConfig = null;
    let pocketVoices = ["alba", "marius", "javert", "jean", "fantine", "cosette", "eponine", "azelma"];
    let allClips = [];
    let activeClipId = null;
    const expandedRaw = new Set();
    const expandedThreads = new Set();

    function configureTransientAudioSession() {
      try {
        if ("audioSession" in navigator && navigator.audioSession) {
          navigator.audioSession.type = "transient";
        }
      } catch (_) {}
    }

    function projectName(cwd) {
      if (!cwd) return "";
      const cleaned = cwd.replace(/[\\/]+$/, "");
      const parts = cleaned.split(/[\\/]/);
      return parts[parts.length - 1] || "";
    }

    function shortHost(host) {
      return (host || "").replace(/\\.local$/i, "");
    }

    function relativeTime(iso) {
      const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
      if (!Number.isFinite(diff)) return "";
      if (diff < 60) return diff + "s ago";
      if (diff < 3600) return Math.floor(diff / 60) + "m ago";
      if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
      return Math.floor(diff / 86400) + "d ago";
    }

    function formatRoute(h) {
      if (!h) return { cls: "silent", text: "Offline" };
      if (h.muted) return { cls: "silent", text: "Muted" };
      if (h.mode === "off") return { cls: "silent", text: "Off" };
      if (h.activeRoute === "rex-speaker" || h.rexSpeaker?.streaming) {
        return { cls: "rex-speaker", text: (h.mode === "auto" ? "Auto" : "On") + " → Rex Speaker" };
      }
      if (h.mode === "on") {
        return { cls: "local", text: "Local → Mac Speakers" };
      }
      if (h.activeRoute === "local") {
        const idle = h.desktopPresence?.idleSeconds;
        const suffix = typeof idle === "number" ? " (" + idle + "s idle)" : "";
        return { cls: "local", text: "Auto → Local" + suffix };
      }
      if (h.activeRoute === "ntfy") {
        const map = {
          "screen-locked": "locked",
          "display-asleep": "screen off",
          "lid-closed": "lid closed",
          "idle": "idle",
          "off-console": "away",
        };
        const reason = map[h.desktopPresence?.reason] || "away";
        return { cls: "ntfy", text: "Auto → ntfy (" + reason + ")" };
      }
      return { cls: "silent", text: "Auto → Silent" };
    }

    function setTab(tab) {
      activeTab = tab;
      tabInbox.classList.toggle("active", tab === "inbox");
      tabSettings.classList.toggle("active", tab === "settings");
      inboxView.classList.toggle("hidden", tab !== "inbox");
      settingsView.classList.toggle("hidden", tab !== "settings");
      if (tab === "settings") {
        void loadSettings();
      }
    }

    tabInbox.onclick = () => setTab("inbox");
    tabSettings.onclick = () => setTab("settings");

    viewTimeline.onclick = () => {
      viewMode = "timeline";
      viewTimeline.classList.add("active");
      viewThreads.classList.remove("active");
      renderInbox();
    };
    viewThreads.onclick = () => {
      viewMode = "threads";
      viewThreads.classList.add("active");
      viewTimeline.classList.remove("active");
      renderInbox();
    };

    async function playClipLocally(clipId) {
      configureTransientAudioSession();
      if (activeClipId === clipId && !player.paused) {
        player.pause();
        activeClipId = null;
        renderInbox();
        return;
      }
      activeClipId = clipId;
      player.src = "/clips/" + encodeURIComponent(clipId) + "/audio";
      try {
        await player.play();
      } catch (_) {
        activeClipId = null;
      }
      renderInbox();
    }

    player.addEventListener("ended", () => { activeClipId = null; renderInbox(); });
    player.addEventListener("pause", () => { if (!player.ended) { activeClipId = null; renderInbox(); } });

    function populateFilterSelect(selectEl, label, values) {
      const current = selectEl.value;
      selectEl.innerHTML = "";
      const allOpt = document.createElement("option");
      allOpt.value = "";
      allOpt.textContent = label + ": all";
      selectEl.appendChild(allOpt);
      for (const v of values) {
        const opt = document.createElement("option");
        opt.value = v;
        opt.textContent = v;
        selectEl.appendChild(opt);
      }
      selectEl.value = values.includes(current) ? current : "";
    }

    function updateFilterOptions(clips) {
      const hosts = [...new Set(clips.map((c) => shortHost(c.host)).filter(Boolean))].sort();
      const projects = [...new Set(clips.map((c) => projectName(c.cwd)).filter(Boolean))].sort();
      const agents = [...new Set(clips.map((c) => c.agent).filter(Boolean))].sort();
      populateFilterSelect(filterHost, "Host", hosts);
      populateFilterSelect(filterProject, "Project", projects);
      populateFilterSelect(filterAgent, "Agent", agents);
    }

    function filteredClips() {
      const q = (searchInput.value || "").trim().toLowerCase();
      const h = filterHost.value;
      const p = filterProject.value;
      const a = filterAgent.value;
      const s = filterStatus.value;
      const hasAny = Boolean(q || h || p || a || s);
      clearFiltersBtn.classList.toggle("hidden", !hasAny);

      return allClips.filter((c) => {
        if (h && shortHost(c.host) !== h) return false;
        if (p && projectName(c.cwd) !== p) return false;
        if (a && c.agent !== a) return false;
        if (s && c.status !== s) return false;
        if (q) {
          const hay = [c.text, c.rawText, c.agent, c.host, projectName(c.cwd), c.voice, c.sink].join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    function buildClipCard(clip) {
      const card = document.createElement("article");
      card.className = "card " + (clip.status || "");

      const head = document.createElement("div");
      head.className = "card-head";

      const chips = document.createElement("div");
      chips.className = "chips";

      const addChip = (text, cls) => {
        const el = document.createElement("span");
        el.className = "chip" + (cls ? " " + cls : "");
        el.textContent = text;
        chips.appendChild(el);
      };

      addChip(clip.agent, "agent");
      const proj = projectName(clip.cwd);
      if (proj) addChip(proj, "project");
      if (clip.host) addChip(shortHost(clip.host));
      addChip(clip.status, "status-" + clip.status);
      if (clip.sink && clip.sink !== clip.status) addChip("→ " + clip.sink);
      if (clip.voice) addChip(clip.voice);

      const timeMeta = document.createElement("span");
      timeMeta.className = "time-meta";
      const dur = clip.durationMs ? " · " + (clip.durationMs / 1000).toFixed(1) + "s" : "";
      timeMeta.textContent = relativeTime(clip.createdAt) + dur;

      head.append(chips, timeMeta);

      const body = document.createElement("p");
      body.className = "clip-text";
      body.textContent = clip.text;

      card.append(head, body);

      if (clip.rawText && clip.rawText.trim() !== clip.text.trim() && expandedRaw.has(clip.id)) {
        const raw = document.createElement("div");
        raw.className = "raw-box";
        raw.textContent = clip.rawText;
        card.appendChild(raw);
      }

      const actions = document.createElement("div");
      actions.className = "actions";

      const playBtn = document.createElement("button");
      const isPlayingHere = activeClipId === clip.id && !player.paused;
      playBtn.className = "btn small " + (isPlayingHere ? "active" : "primary");
      playBtn.textContent = isPlayingHere ? "Pause" : "Play here";
      playBtn.onclick = () => playClipLocally(clip.id);
      actions.appendChild(playBtn);

      const hostBtn = document.createElement("button");
      hostBtn.className = "btn small";
      hostBtn.textContent = "Replay on host";
      hostBtn.onclick = async () => {
        await fetch("/playback/replay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clipId: clip.id }),
        });
        await refresh();
      };
      actions.appendChild(hostBtn);

      if (clip.rawText && clip.rawText.trim() !== clip.text.trim()) {
        const rawBtn = document.createElement("button");
        rawBtn.className = "btn small";
        rawBtn.textContent = expandedRaw.has(clip.id) ? "Hide original" : "Original text";
        rawBtn.onclick = () => {
          if (expandedRaw.has(clip.id)) expandedRaw.delete(clip.id);
          else expandedRaw.add(clip.id);
          renderInbox();
        };
        actions.appendChild(rawBtn);
      }

      card.appendChild(actions);
      return card;
    }

    function renderInbox() {
      const clips = filteredClips();
      if (!clips.length) {
        clipList.innerHTML = '<div class="empty">No matching voice clips.</div>';
        return;
      }
      clipList.innerHTML = "";

      if (viewMode === "timeline") {
        for (const clip of clips) {
          clipList.appendChild(buildClipCard(clip));
        }
        return;
      }

      // Atuin-style thread grouping by sessionId / blockId / (host+agent+project)
      const groups = new Map();
      for (const clip of clips) {
        const key =
          clip.sessionId ||
          clip.blockId ||
          (shortHost(clip.host) + ":" + clip.agent + ":" + (projectName(clip.cwd) || "general"));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(clip);
      }

      for (const [key, items] of groups.entries()) {
        const latest = items[0];
        const unheardInThread = items.filter((i) => i.status === "unheard").length;
        const wrap = document.createElement("div");
        wrap.className = "thread-card";

        const head = document.createElement("div");
        head.className = "thread-head";
        const left = document.createElement("div");
        left.style.minWidth = "0";

        const chips = document.createElement("div");
        chips.className = "chips";
        const addChip = (text, cls) => {
          const el = document.createElement("span");
          el.className = "chip" + (cls ? " " + cls : "");
          el.textContent = text;
          chips.appendChild(el);
        };
        addChip(latest.agent, "agent");
        const proj = projectName(latest.cwd);
        if (proj) addChip(proj, "project");
        if (latest.host) addChip(shortHost(latest.host));
        addChip(items.length + (items.length === 1 ? " clip" : " clips"));
        if (unheardInThread > 0) addChip(unheardInThread + " unheard", "status-unheard");

        const preview = document.createElement("div");
        preview.style.marginTop = "6px";
        preview.style.fontSize = "13px";
        preview.style.color = "var(--muted)";
        preview.textContent = latest.text.slice(0, 140) + (latest.text.length > 140 ? "…" : "");

        left.append(chips, preview);

        const right = document.createElement("span");
        right.className = "time-meta";
        right.textContent = (expandedThreads.has(key) ? "▾ " : "▸ ") + relativeTime(latest.createdAt);

        head.append(left, right);
        head.onclick = () => {
          if (expandedThreads.has(key)) expandedThreads.delete(key);
          else expandedThreads.add(key);
          renderInbox();
        };
        wrap.appendChild(head);

        if (expandedThreads.has(key)) {
          const body = document.createElement("div");
          body.className = "thread-body";
          for (const clip of items) {
            body.appendChild(buildClipCard(clip));
          }
          wrap.appendChild(body);
        }

        clipList.appendChild(wrap);
      }
    }

    async function refreshModels(customUrl) {
      const url = (customUrl ?? cfgSumUrl.value ?? "").trim() || "http://127.0.0.1:8000/v1";
      modelsStatus.textContent = "Querying " + url + "…";
      try {
        const res = await fetch("/models?url=" + encodeURIComponent(url));
        const data = await res.json();
        const prev = cfgSumModel.value || currentConfig?.summarize?.model || "";
        cfgSumModel.innerHTML = "";

        const offOpt = document.createElement("option");
        offOpt.value = "";
        offOpt.textContent = "Off (deterministic regex only)";
        cfgSumModel.appendChild(offOpt);

        const models = Array.isArray(data.models) ? data.models : [];
        const seen = new Set();
        for (const m of models) {
          const alias = Array.isArray(m.aliases) && m.aliases.length > 0 ? m.aliases[0] : m.id;
          const val = alias || m.id;
          if (!val || seen.has(val)) continue;
          seen.add(val);
          const opt = document.createElement("option");
          opt.value = val;
          const labelParts = [m.name || m.id];
          if (alias && alias !== m.id) labelParts.push("(" + alias + ")");
          if (m.peer) labelParts.push("[" + m.peer + "]");
          opt.textContent = labelParts.join(" ");
          cfgSumModel.appendChild(opt);
        }

        if (prev && !seen.has(prev)) {
          const customOpt = document.createElement("option");
          customOpt.value = prev;
          customOpt.textContent = prev + " (configured)";
          cfgSumModel.appendChild(customOpt);
        }
        cfgSumModel.value = prev;
        modelsStatus.textContent = data.ok
          ? models.length + " model(s) discovered"
          : "Could not reach model server (" + (data.error || "offline") + ")";
      } catch (err) {
        modelsStatus.textContent = "Model discovery failed";
      }
    }

    async function loadSettings() {
      settingsToast.textContent = "";
      try {
        const [cfgRes, devRes] = await Promise.all([fetch("/config"), fetch("/devices")]);
        const cfgData = await cfgRes.json();
        const devData = await devRes.json();
        currentConfig = cfgData.config;
        if (Array.isArray(cfgData.pocketVoices)) pocketVoices = cfgData.pocketVoices;

        cfgDevice.innerHTML = '<option value="">System Default</option>';
        const devices = Array.isArray(devData.devices) ? devData.devices : [];
        for (const d of devices) {
          const opt = document.createElement("option");
          opt.value = d.name;
          opt.textContent = d.name + (d.isDefault ? " (default)" : "");
          cfgDevice.appendChild(opt);
        }
        cfgDevice.value = currentConfig.audio?.preferDevice || "";

        cfgIdleSec.value = String(currentConfig.audio?.desktopIdleThresholdSec || 300);
        cfgAnnounce.value = currentConfig.audio?.announceSource || "on-change";
        cfgPresence.checked = currentConfig.audio?.desktopPresenceInAuto !== false;
        cfgReconnectCatchup.checked = Boolean(currentConfig.audio?.catchupOnRexReconnect);

        cfgTtsBackend.value = currentConfig.tts?.backend || "auto";
        cfgTtsIdle.value = String(currentConfig.tts?.idleTimeoutMs ?? 180000);
        cfgTtsHttpUrl.value = currentConfig.tts?.httpUrl || "";
        cfgTtsHttpModel.value = currentConfig.tts?.httpModel || "kokoro";

        agentVoicesGrid.innerHTML = "";
        const agents = Object.keys(currentConfig.tts?.agentVoices || { agy: "cosette", claude: "alba", codex: "marius", pi: "fantine", "pi-roam": "alba" });
        for (const agent of agents) {
          const wrap = document.createElement("div");
          wrap.className = "field";
          const lbl = document.createElement("label");
          lbl.textContent = agent + " voice";
          const sel = document.createElement("select");
          sel.dataset.agentVoice = agent;
          const curVoice = currentConfig.tts?.agentVoices?.[agent] || "alba";
          const list = pocketVoices.includes(curVoice) ? pocketVoices : [curVoice, ...pocketVoices];
          for (const v of list) {
            const o = document.createElement("option");
            o.value = v;
            o.textContent = v;
            sel.appendChild(o);
          }
          sel.value = curVoice;
          wrap.append(lbl, sel);
          agentVoicesGrid.appendChild(wrap);
        }

        cfgSumUrl.value = currentConfig.summarize?.url || "http://127.0.0.1:8000/v1";
        cfgSumTimeout.value = String(currentConfig.summarize?.timeoutMs || 8000);
        cfgSumPrompt.value = currentConfig.summarize?.prompt || "";

        cfgNtfyEnabled.checked = Boolean(currentConfig.ntfy?.enabled);
        cfgNtfyServer.value = currentConfig.ntfy?.serverUrl || "https://ntfy.sh";
        cfgNtfyTopic.value = currentConfig.ntfy?.topic || "";
        cfgNtfyPriority.value = currentConfig.ntfy?.priority || "high";

        await refreshModels(cfgSumUrl.value);
      } catch (err) {
        settingsToast.className = "toast err";
        settingsToast.textContent = "Failed to load settings";
      }
    }

    saveSettingsBtn.onclick = async () => {
      const agentVoices = {};
      for (const sel of agentVoicesGrid.querySelectorAll("select[data-agent-voice]")) {
        agentVoices[sel.dataset.agentVoice] = sel.value;
      }
      const patch = {
        audio: {
          preferDevice: cfgDevice.value,
          desktopIdleThresholdSec: Number(cfgIdleSec.value),
          announceSource: cfgAnnounce.value,
          desktopPresenceInAuto: cfgPresence.checked,
          catchupOnRexReconnect: cfgReconnectCatchup.checked,
        },
        tts: {
          backend: cfgTtsBackend.value,
          idleTimeoutMs: Number(cfgTtsIdle.value),
          httpUrl: cfgTtsHttpUrl.value.trim(),
          httpModel: cfgTtsHttpModel.value.trim(),
          agentVoices,
        },
        summarize: {
          url: cfgSumModel.value ? cfgSumUrl.value.trim() : "",
          model: cfgSumModel.value,
          timeoutMs: Number(cfgSumTimeout.value),
          prompt: cfgSumPrompt.value.trim(),
        },
        ntfy: {
          enabled: cfgNtfyEnabled.checked,
          serverUrl: cfgNtfyServer.value.trim() || "https://ntfy.sh",
          topic: cfgNtfyTopic.value.trim(),
          priority: cfgNtfyPriority.value,
        },
      };

      try {
        const res = await fetch("/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Save failed");
        currentConfig = data.config;
        settingsToast.className = "toast";
        settingsToast.textContent = "Saved & applied live";
        await refresh();
      } catch (err) {
        settingsToast.className = "toast err";
        settingsToast.textContent = err.message || "Save failed";
      }
    };

    testVoiceBtn.onclick = async () => {
      settingsToast.className = "toast";
      settingsToast.textContent = "Synthesizing test clip…";
      try {
        const res = await fetch("/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Voice settings check. Your current audio device and voice engine are working.",
            agent: "agy",
            source: "cli",
            forceSpeak: true,
          }),
        });
        if (!res.ok) throw new Error("Speak failed");
        settingsToast.textContent = "Playing test clip on host";
        await refresh();
      } catch (err) {
        settingsToast.className = "toast err";
        settingsToast.textContent = err.message || "Test failed";
      }
    };

    refreshModelsBtn.onclick = () => void refreshModels(cfgSumUrl.value);

    for (const btn of modeSeg.querySelectorAll("button[data-mode]")) {
      btn.onclick = async () => {
        await fetch("/playback/mode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: btn.dataset.mode }),
        });
        await refresh();
      };
    }

    muteBtn.onclick = async () => {
      await fetch(currentHealth?.muted ? "/playback/unmute" : "/playback/mute", { method: "POST" });
      await refresh();
    };
    catchupBtn.onclick = async () => { await fetch("/playback/catchup", { method: "POST" }); await refresh(); };
    stopBtn.onclick = async () => {
      player.pause();
      activeClipId = null;
      await fetch("/playback/stop", { method: "POST" });
      await refresh();
    };
    refreshBtn.onclick = () => void refresh();

    searchInput.oninput = () => renderInbox();
    filterHost.onchange = () => renderInbox();
    filterProject.onchange = () => renderInbox();
    filterAgent.onchange = () => renderInbox();
    filterStatus.onchange = () => renderInbox();
    clearFiltersBtn.onclick = () => {
      searchInput.value = "";
      filterHost.value = "";
      filterProject.value = "";
      filterAgent.value = "";
      filterStatus.value = "";
      renderInbox();
    };

    async function refresh() {
      try {
        const [hRes, cRes] = await Promise.all([fetch("/health"), fetch("/clips?limit=150")]);
        currentHealth = await hRes.json();
        const data = await cRes.json();
        allClips = data.clips || [];

        const route = formatRoute(currentHealth);
        routePill.className = "route-pill " + route.cls;
        routeText.textContent = route.text;

        for (const btn of modeSeg.querySelectorAll("button[data-mode]")) {
          btn.classList.toggle("active", btn.dataset.mode === currentHealth.mode);
        }
        muteBtn.textContent = currentHealth.muted ? "Unmute" : "Mute";
        muteBtn.className = currentHealth.muted ? "btn danger" : "btn";

        const ttsMb = currentHealth.tts?.rssBytes ? Math.round(currentHealth.tts.rssBytes / (1024 * 1024)) + " MB" : "0 MB";
        statusSub.textContent =
          "TTS: " + (currentHealth.tts?.backend || "auto") + " (" + (currentHealth.tts?.warm ? "warm " + ttsMb : "idle 0 MB") + ")" +
          "  ·  Unheard: " + currentHealth.unheardCount +
          "  ·  Queue: " + currentHealth.queueLength;

        updateFilterOptions(allClips);
        renderInbox();
      } catch (_) {
        routePill.className = "route-pill silent";
        routeText.textContent = "Daemon offline";
        statusSub.textContent = "Could not reach rex-voice daemon";
      }
    }

    document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
    void refresh();
  </script>
</body>
</html>`;
}
