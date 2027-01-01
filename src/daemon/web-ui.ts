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
    .route-pill.mic-warn { color: var(--amber); border-color: rgba(245, 158, 11, 0.45); background: var(--amber-soft); }
    .route-pill.mic-warn .dot { background: var(--amber); }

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
    .btn.recording { border-color: var(--red); color: var(--red); background: var(--red-soft); }
    .btn.small { padding: 4px 9px; font-size: 11px; border-radius: 7px; }
    a.rss-link {
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      color: var(--muted);
    }
    a.rss-link:hover { color: var(--text); }

    .status-sub {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      margin-top: 7px;
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
    }
    .global-toast {
      font-size: 11px;
      font-family: var(--mono);
      color: var(--green);
      transition: opacity 150ms ease;
    }
    .global-toast.err { color: var(--red); }

    .prompts-panel {
      margin-bottom: 14px;
      background: var(--surface);
      border: 1px solid rgba(245, 158, 11, 0.45);
      border-left: 3px solid var(--amber);
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .prompts-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      font-weight: 700;
      font-family: var(--mono);
      color: var(--amber);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .prompt-item {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .prompt-question {
      margin: 0;
      font-size: 14px;
      line-height: 1.45;
      color: var(--text);
      white-space: pre-wrap;
    }
    .prompt-choices {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .prompt-reply-row {
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: wrap;
    }
    .prompt-reply-row input {
      flex: 1;
      min-width: 160px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 13px;
      outline: none;
    }
    .prompt-reply-row input:focus { border-color: var(--accent); }

    .dictate-bar {
      margin-bottom: 14px;
      background: var(--surface);
      border: 1px solid rgba(96, 165, 250, 0.4);
      border-radius: 12px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .dictate-text {
      margin: 0;
      font-size: 13px;
      line-height: 1.45;
      color: var(--text);
      white-space: pre-wrap;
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
          <span id="micBadge" class="route-pill mic-warn hidden"><span class="dot"></span><span>mic in use · muted auto</span></span>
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
          <button id="briefingBtn" class="btn primary">Briefing</button>
          <button id="catchupBtn" class="btn">Catchup</button>
          <button id="dictateBtn" class="btn hidden" title="Record voice memo / transcribe">Dictate</button>
          <button id="stopBtn" class="btn">Stop</button>
          <button id="refreshBtn" class="btn">Refresh</button>
          <a id="rssLink" class="btn small rss-link" href="/feed.xml" target="_blank" rel="noopener" title="Podcast RSS feed">RSS</a>
        </div>
      </div>

      <div class="status-sub">
        <span id="statusSub">Connecting to daemon…</span>
        <span id="globalToast" class="global-toast"></span>
      </div>
    </header>

    <section id="inboxView">
      <div id="promptsPanel" class="prompts-panel hidden" aria-live="polite"></div>

      <div id="dictateBar" class="dictate-bar hidden">
        <div class="card-head" style="margin-bottom: 0;">
          <span class="chip agent">Transcribed voice</span>
          <span id="dictateMeta" class="time-meta"></span>
        </div>
        <p id="dictateText" class="dictate-text"></p>
        <div class="actions">
          <button id="dictateCopyBtn" class="btn small primary">Copy</button>
          <button id="dictateSpeakBtn" class="btn small">Speak</button>
          <button id="dictateDismissBtn" class="btn small">Dismiss</button>
        </div>
      </div>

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
          <div class="field">
            <label for="cfgSubagentMode">Subagent Replies</label>
            <select id="cfgSubagentMode">
              <option value="suppress">Suppress (default)</option>
              <option value="cue">Play cue earcon</option>
              <option value="speak">Speak report</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgSubagentCue">Subagent Cue Earcon</label>
            <select id="cfgSubagentCue">
              <option value="done">done (default)</option>
              <option value="info">info</option>
              <option value="success">success</option>
              <option value="warn">warn</option>
              <option value="error">error</option>
              <option value="prompt">prompt</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgDuckLevel">Other Audio Duck Level (macOS)</label>
            <select id="cfgDuckLevel">
              <option value="0">0% (mute other apps)</option>
              <option value="0.1">10%</option>
              <option value="0.15">15%</option>
              <option value="0.25">25% (default)</option>
              <option value="0.35">35%</option>
              <option value="0.5">50%</option>
            </select>
          </div>
        </div>
        <div style="margin-top: 10px; display: flex; flex-direction: column; gap: 8px;">
          <label class="toggle-row">
            <span>Auto desktop presence detection (macOS)</span>
            <input id="cfgPresence" type="checkbox" />
          </label>
          <label class="toggle-row">
            <span>Pause desktop speech while microphone is active</span>
            <input id="cfgSuppressMic" type="checkbox" />
          </label>
          <label class="toggle-row">
            <span>Lower other apps' audio while speaking (macOS)</span>
            <input id="cfgDuckOtherAudio" type="checkbox" />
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
        <h2>Speech-to-Text (STT)</h2>
        <p class="sub">Configure voice transcription for prompt replies and quick dictation via local whisper or an OpenAI-compatible HTTP endpoint.</p>
        <div class="field-grid">
          <div class="field">
            <label for="cfgSttBackend">STT Backend</label>
            <select id="cfgSttBackend">
              <option value="auto">Auto (Local Whisper → HTTP)</option>
              <option value="local-whisper">Local Whisper</option>
              <option value="http">OpenAI HTTP STT</option>
            </select>
          </div>
          <div class="field">
            <label for="cfgSttHttpUrl">STT HTTP URL</label>
            <input id="cfgSttHttpUrl" type="url" placeholder="http://127.0.0.1:8000/v1" />
          </div>
          <div class="field">
            <label for="cfgSttHttpModel">STT HTTP Model</label>
            <input id="cfgSttHttpModel" type="text" placeholder="whisper-1" />
          </div>
          <div class="field">
            <label for="cfgSttLanguage">Language (optional)</label>
            <input id="cfgSttLanguage" type="text" placeholder="auto (e.g. en)" />
          </div>
        </div>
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
    const micBadge = document.getElementById("micBadge");
    const statusSub = document.getElementById("statusSub");
    const globalToast = document.getElementById("globalToast");
    const promptsPanel = document.getElementById("promptsPanel");
    const dictateBar = document.getElementById("dictateBar");
    const dictateMeta = document.getElementById("dictateMeta");
    const dictateText = document.getElementById("dictateText");
    const dictateCopyBtn = document.getElementById("dictateCopyBtn");
    const dictateSpeakBtn = document.getElementById("dictateSpeakBtn");
    const dictateDismissBtn = document.getElementById("dictateDismissBtn");
    const clipList = document.getElementById("clipList");
    const tabInbox = document.getElementById("tabInbox");
    const tabSettings = document.getElementById("tabSettings");
    const inboxView = document.getElementById("inboxView");
    const settingsView = document.getElementById("settingsView");
    const modeSeg = document.getElementById("modeSeg");
    const muteBtn = document.getElementById("muteBtn");
    const briefingBtn = document.getElementById("briefingBtn");
    const catchupBtn = document.getElementById("catchupBtn");
    const dictateBtn = document.getElementById("dictateBtn");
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
    const cfgSubagentMode = document.getElementById("cfgSubagentMode");
    const cfgSubagentCue = document.getElementById("cfgSubagentCue");
    const cfgPresence = document.getElementById("cfgPresence");
    const cfgSuppressMic = document.getElementById("cfgSuppressMic");
    const cfgDuckOtherAudio = document.getElementById("cfgDuckOtherAudio");
    const cfgDuckLevel = document.getElementById("cfgDuckLevel");
    const cfgReconnectCatchup = document.getElementById("cfgReconnectCatchup");
    const cfgTtsBackend = document.getElementById("cfgTtsBackend");
    const cfgTtsIdle = document.getElementById("cfgTtsIdle");
    const cfgTtsHttpUrl = document.getElementById("cfgTtsHttpUrl");
    const cfgTtsHttpModel = document.getElementById("cfgTtsHttpModel");
    const agentVoicesGrid = document.getElementById("agentVoicesGrid");
    const cfgSttBackend = document.getElementById("cfgSttBackend");
    const cfgSttHttpUrl = document.getElementById("cfgSttHttpUrl");
    const cfgSttHttpModel = document.getElementById("cfgSttHttpModel");
    const cfgSttLanguage = document.getElementById("cfgSttLanguage");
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
    let pendingPrompts = [];
    let renderedPromptSig = "";
    const promptDrafts = new Map();
    let activeClipId = null;
    const expandedRaw = new Set();
    const expandedThreads = new Set();

    let toastTimer = null;
    let eventSource = null;
    let sseConnected = false;
    let sseRefreshTimer = null;
    let sseReconnectTimer = null;
    let fallbackPollTimer = null;

    const canRecordVoice = Boolean(
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function" &&
      typeof MediaRecorder !== "undefined"
    );
    let activeRecorder = null;
    let activeRecordingTarget = null;
    let activeRecordingStream = null;

    if (canRecordVoice) {
      dictateBtn.classList.remove("hidden");
    }

    function showToast(msg, isError) {
      if (toastTimer) clearTimeout(toastTimer);
      globalToast.className = isError ? "global-toast err" : "global-toast";
      globalToast.textContent = msg || "";
      if (msg) {
        toastTimer = setTimeout(() => {
          globalToast.textContent = "";
        }, 4500);
      }
    }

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
          "mic-in-use": "mic in use",
        };
        const reason = map[h.desktopPresence?.reason] || "away";
        return { cls: "ntfy", text: "Auto → ntfy (" + reason + ")" };
      }
      if (h.desktopPresence?.reason === "mic-in-use") {
        return { cls: "ntfy", text: "Auto → Silent (mic in use)" };
      }
      return { cls: "silent", text: "Auto → Silent" };
    }

    function pickRecorderMimeType() {
      if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
        return "";
      }
      const candidates = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/mp4",
        "audio/ogg;codecs=opus",
      ];
      for (const mime of candidates) {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      }
      return "";
    }

    function stopActiveStream() {
      if (activeRecordingStream) {
        for (const track of activeRecordingStream.getTracks()) {
          try { track.stop(); } catch (_) {}
        }
        activeRecordingStream = null;
      }
    }

    async function toggleVoiceRecording(targetKey, buttonEl, onTranscribed) {
      if (!canRecordVoice) {
        showToast("Voice recording is not supported in this browser", true);
        return;
      }

      // Stop if currently recording this target
      if (activeRecorder && activeRecorder.state === "recording") {
        const wasSame = activeRecordingTarget === targetKey;
        try { activeRecorder.stop(); } catch (_) {}
        if (wasSame) return;
      }

      const idleLabel = buttonEl.dataset.idleLabel || buttonEl.textContent || "Mic";
      buttonEl.dataset.idleLabel = idleLabel;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        activeRecordingStream = stream;
        const mimeType = pickRecorderMimeType();
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        const chunks = [];
        activeRecorder = recorder;
        activeRecordingTarget = targetKey;

        buttonEl.classList.add("recording");
        buttonEl.textContent = "Stop rec";
        showToast("Recording… click Stop rec when done");

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        recorder.onerror = () => {
          stopActiveStream();
          activeRecorder = null;
          activeRecordingTarget = null;
          buttonEl.classList.remove("recording");
          buttonEl.textContent = idleLabel;
          showToast("Recording failed", true);
        };

        recorder.onstop = async () => {
          stopActiveStream();
          activeRecorder = null;
          activeRecordingTarget = null;
          buttonEl.classList.remove("recording");
          buttonEl.textContent = "Transcribing…";
          buttonEl.disabled = true;

          try {
            const actualMime = recorder.mimeType || mimeType || "audio/webm";
            const blob = new Blob(chunks, { type: actualMime });
            if (blob.size === 0) {
              showToast("No audio captured", true);
              return;
            }
            const res = await fetch("/transcribe", {
              method: "POST",
              headers: { "Content-Type": actualMime },
              body: blob,
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              showToast(data.error || "Transcription failed (is STT configured?)", true);
              return;
            }
            const text = typeof data.text === "string" ? data.text.trim() : "";
            if (!text) {
              showToast("No speech detected", true);
              return;
            }
            showToast("Transcribed (" + (data.backend || "stt") + ")");
            onTranscribed(text, data);
          } catch (err) {
            showToast(err && err.message ? err.message : "Transcription request failed", true);
          } finally {
            buttonEl.disabled = false;
            buttonEl.textContent = idleLabel;
          }
        };

        recorder.start();
      } catch (err) {
        stopActiveStream();
        activeRecorder = null;
        activeRecordingTarget = null;
        buttonEl.classList.remove("recording");
        buttonEl.textContent = idleLabel;
        showToast(err && err.message ? err.message : "Microphone access denied", true);
      }
    }

    async function submitPromptResponse(promptId, answer) {
      const trimmed = (answer || "").trim();
      if (!trimmed) {
        showToast("Enter a reply first", true);
        return false;
      }
      try {
        const res = await fetch("/prompts/" + encodeURIComponent(promptId) + "/respond", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answer: trimmed, answeredBy: "web" }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showToast(data.error || "Failed to send reply", true);
          return false;
        }
        promptDrafts.delete(promptId);
        showToast("Reply sent");
        await refresh();
        return true;
      } catch (err) {
        showToast(err && err.message ? err.message : "Failed to send reply", true);
        return false;
      }
    }

    function renderPromptsPanel(force) {
      const list = Array.isArray(pendingPrompts) ? pendingPrompts : [];
      const sig = list.map((p) => p.id + ":" + p.status + ":" + (p.choices || []).join("|")).join(";");
      if (!force && sig === renderedPromptSig) return;
      renderedPromptSig = sig;

      if (!list.length) {
        promptsPanel.classList.add("hidden");
        promptsPanel.innerHTML = "";
        return;
      }

      promptsPanel.classList.remove("hidden");
      promptsPanel.innerHTML = "";

      const header = document.createElement("div");
      header.className = "prompts-header";
      header.textContent = "Pending " + (list.length === 1 ? "Prompt" : "Prompts (" + list.length + ")");
      promptsPanel.appendChild(header);

      for (const p of list) {
        const item = document.createElement("div");
        item.className = "prompt-item";

        const head = document.createElement("div");
        head.className = "card-head";
        head.style.marginBottom = "0";

        const chips = document.createElement("div");
        chips.className = "chips";
        const agentChip = document.createElement("span");
        agentChip.className = "chip agent";
        agentChip.textContent = p.agent || "agent";
        chips.appendChild(agentChip);

        const proj = projectName(p.cwd);
        if (proj) {
          const projChip = document.createElement("span");
          projChip.className = "chip project";
          projChip.textContent = proj;
          chips.appendChild(projChip);
        }

        const timeMeta = document.createElement("span");
        timeMeta.className = "time-meta";
        timeMeta.textContent = relativeTime(p.createdAt);

        head.append(chips, timeMeta);

        const question = document.createElement("p");
        question.className = "prompt-question";
        question.textContent = p.question;

        item.append(head, question);

        if (Array.isArray(p.choices) && p.choices.length > 0) {
          const choicesRow = document.createElement("div");
          choicesRow.className = "prompt-choices";
          for (const choice of p.choices) {
            const cBtn = document.createElement("button");
            cBtn.className = "btn small primary";
            cBtn.textContent = choice;
            cBtn.onclick = async () => {
              cBtn.disabled = true;
              await submitPromptResponse(p.id, choice);
              cBtn.disabled = false;
            };
            choicesRow.appendChild(cBtn);
          }
          item.appendChild(choicesRow);
        }

        const replyRow = document.createElement("div");
        replyRow.className = "prompt-reply-row";

        const input = document.createElement("input");
        input.type = "text";
        input.placeholder = "Type a reply…";
        input.value = promptDrafts.get(p.id) || "";
        input.oninput = () => promptDrafts.set(p.id, input.value);

        const sendBtn = document.createElement("button");
        sendBtn.className = "btn small primary";
        sendBtn.textContent = "Send";

        const doSend = async () => {
          sendBtn.disabled = true;
          input.disabled = true;
          const ok = await submitPromptResponse(p.id, input.value);
          if (!ok) {
            sendBtn.disabled = false;
            input.disabled = false;
          }
        };

        sendBtn.onclick = doSend;
        input.onkeydown = (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            void doSend();
          }
        };

        replyRow.appendChild(input);

        if (canRecordVoice) {
          const micBtn = document.createElement("button");
          micBtn.className = "btn small";
          micBtn.textContent = "Mic";
          micBtn.title = "Record voice reply";
          micBtn.onclick = () => {
            void toggleVoiceRecording("prompt:" + p.id, micBtn, (text) => {
              const nextVal = input.value ? input.value.trimEnd() + " " + text : text;
              input.value = nextVal;
              promptDrafts.set(p.id, nextVal);
              input.focus();
            });
          };
          replyRow.appendChild(micBtn);
        }

        replyRow.appendChild(sendBtn);
        item.appendChild(replyRow);
        promptsPanel.appendChild(item);
      }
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
        cfgSubagentMode.value = currentConfig.audio?.subagentMode || "suppress";
        cfgSubagentCue.value = currentConfig.audio?.subagentCue || "done";
        cfgPresence.checked = currentConfig.audio?.desktopPresenceInAuto !== false;
        cfgSuppressMic.checked = currentConfig.audio?.suppressDuringMicUse !== false;
        cfgDuckOtherAudio.checked = currentConfig.audio?.duckOtherAudio !== false;
        cfgDuckLevel.value = String(currentConfig.audio?.duckLevel ?? 0.25);
        cfgReconnectCatchup.checked = Boolean(currentConfig.audio?.catchupOnRexReconnect);

        cfgTtsBackend.value = currentConfig.tts?.backend || "auto";
        cfgTtsIdle.value = String(currentConfig.tts?.idleTimeoutMs ?? 180000);
        cfgTtsHttpUrl.value = currentConfig.tts?.httpUrl || "";
        cfgTtsHttpModel.value = currentConfig.tts?.httpModel || "kokoro";

        cfgSttBackend.value = currentConfig.stt?.backend || "auto";
        cfgSttHttpUrl.value = currentConfig.stt?.httpUrl || "";
        cfgSttHttpModel.value = currentConfig.stt?.httpModel || "whisper-1";
        cfgSttLanguage.value = currentConfig.stt?.language || "";

        agentVoicesGrid.innerHTML = "";
        const agents = Object.keys(currentConfig.tts?.agentVoices || { agy: "cosette", claude: "alba", codex: "marius", pi: "fantine" });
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
          subagentMode: cfgSubagentMode.value,
          subagentCue: cfgSubagentCue.value,
          desktopPresenceInAuto: cfgPresence.checked,
          suppressDuringMicUse: cfgSuppressMic.checked,
          duckOtherAudio: cfgDuckOtherAudio.checked,
          duckLevel: Number(cfgDuckLevel.value),
          catchupOnRexReconnect: cfgReconnectCatchup.checked,
        },
        tts: {
          backend: cfgTtsBackend.value,
          idleTimeoutMs: Number(cfgTtsIdle.value),
          httpUrl: cfgTtsHttpUrl.value.trim(),
          httpModel: cfgTtsHttpModel.value.trim(),
          agentVoices,
        },
        stt: {
          backend: cfgSttBackend.value,
          httpUrl: cfgSttHttpUrl.value.trim(),
          httpModel: cfgSttHttpModel.value.trim(),
          language: cfgSttLanguage.value.trim(),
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
    briefingBtn.onclick = async () => {
      briefingBtn.disabled = true;
      showToast("Generating briefing…");
      try {
        const res = await fetch("/briefing", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ markHeard: true }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          showToast(data.error || "Briefing failed", true);
        } else {
          const count = Array.isArray(data.includedClipIds) ? data.includedClipIds.length : 0;
          if (count > 0) {
            showToast("Briefing queued (" + count + (count === 1 ? " clip)" : " clips)"));
          } else {
            showToast("No unheard clips");
          }
        }
        await refresh();
      } catch (err) {
        showToast(err && err.message ? err.message : "Briefing failed", true);
      } finally {
        briefingBtn.disabled = false;
      }
    };
    catchupBtn.onclick = async () => { await fetch("/playback/catchup", { method: "POST" }); await refresh(); };
    dictateBtn.onclick = () => {
      void toggleVoiceRecording("header", dictateBtn, (text, data) => {
        dictateText.textContent = text;
        dictateMeta.textContent = data && data.backend ? "via " + data.backend : "";
        dictateBar.classList.remove("hidden");
      });
    };
    dictateCopyBtn.onclick = async () => {
      const text = dictateText.textContent || "";
      if (!text) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          showToast("Copied transcript");
        } else {
          showToast("Clipboard unavailable", true);
        }
      } catch (_) {
        showToast("Copy failed", true);
      }
    };
    dictateSpeakBtn.onclick = async () => {
      const text = (dictateText.textContent || "").trim();
      if (!text) return;
      try {
        const res = await fetch("/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, agent: "web", source: "http", forceSpeak: true }),
        });
        if (!res.ok) throw new Error("Speak failed");
        showToast("Queued transcript for playback");
        await refresh();
      } catch (err) {
        showToast(err && err.message ? err.message : "Speak failed", true);
      }
    };
    dictateDismissBtn.onclick = () => {
      dictateBar.classList.add("hidden");
      dictateText.textContent = "";
    };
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

    function applyHealthUi(h) {
      currentHealth = h;
      const route = formatRoute(currentHealth);
      routePill.className = "route-pill " + route.cls;
      routeText.textContent = route.text;

      const micActive = currentHealth?.desktopPresence?.reason === "mic-in-use";
      micBadge.classList.toggle("hidden", !micActive);

      for (const btn of modeSeg.querySelectorAll("button[data-mode]")) {
        btn.classList.toggle("active", btn.dataset.mode === currentHealth.mode);
      }
      muteBtn.textContent = currentHealth.muted ? "Unmute" : "Mute";
      muteBtn.className = currentHealth.muted ? "btn danger" : "btn";

      const ttsMb = currentHealth.tts?.rssBytes ? Math.round(currentHealth.tts.rssBytes / (1024 * 1024)) + " MB" : "0 MB";
      const liveTag = sseConnected ? "Live" : "Polling";
      const promptCount = pendingPrompts.length || currentHealth.pendingPrompts || 0;
      statusSub.textContent =
        liveTag +
        "  ·  TTS: " + (currentHealth.tts?.backend || "auto") + " (" + (currentHealth.tts?.warm ? "warm " + ttsMb : "idle 0 MB") + ")" +
        "  ·  Unheard: " + currentHealth.unheardCount +
        "  ·  Queue: " + currentHealth.queueLength +
        (promptCount > 0 ? "  ·  Prompts: " + promptCount : "");
    }

    async function refresh() {
      try {
        const [hRes, cRes, pRes] = await Promise.all([
          fetch("/health"),
          fetch("/clips?limit=150"),
          fetch("/prompts?status=pending"),
        ]);
        const hData = await hRes.json();
        const cData = await cRes.json();
        const pData = pRes.ok ? await pRes.json().catch(() => ({ prompts: [] })) : { prompts: [] };

        allClips = cData.clips || [];
        pendingPrompts = Array.isArray(pData.prompts) ? pData.prompts : [];

        applyHealthUi(hData);
        renderPromptsPanel(false);
        updateFilterOptions(allClips);
        renderInbox();
      } catch (_) {
        routePill.className = "route-pill silent";
        routeText.textContent = "Daemon offline";
        micBadge.classList.add("hidden");
        statusSub.textContent = "Could not reach rex-voice daemon";
      }
    }

    function scheduleSseRefresh() {
      if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
      sseRefreshTimer = setTimeout(() => {
        sseRefreshTimer = null;
        void refresh();
      }, 150);
    }

    function startFallbackPolling() {
      if (fallbackPollTimer) return;
      fallbackPollTimer = setInterval(() => {
        if (!document.hidden && !sseConnected) {
          void refresh();
        }
      }, 10000);
    }

    function stopFallbackPolling() {
      if (!fallbackPollTimer) return;
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }

    function connectSse() {
      if (typeof EventSource === "undefined") {
        startFallbackPolling();
        return;
      }
      if (sseReconnectTimer) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
      }
      if (eventSource) {
        try { eventSource.close(); } catch (_) {}
        eventSource = null;
      }

      const es = new EventSource("/events");
      eventSource = es;

      es.addEventListener("open", () => {
        sseConnected = true;
        stopFallbackPolling();
        if (currentHealth) applyHealthUi(currentHealth);
      });

      es.addEventListener("snapshot", (ev) => {
        sseConnected = true;
        stopFallbackPolling();
        try {
          const payload = JSON.parse(ev.data);
          if (payload && payload.data) {
            if (Array.isArray(payload.data.pendingPrompts)) {
              pendingPrompts = payload.data.pendingPrompts;
              renderPromptsPanel(false);
            }
            if (payload.data.health) {
              applyHealthUi(payload.data.health);
            }
          }
        } catch (_) {}
      });

      const reactiveEvents = [
        "clip.created",
        "clip.playing",
        "clip.finished",
        "clip.updated",
        "route.changed",
        "presence.changed",
        "prompt.created",
        "prompt.resolved",
        "queue.changed",
      ];
      for (const evtName of reactiveEvents) {
        es.addEventListener(evtName, () => {
          scheduleSseRefresh();
        });
      }

      es.onerror = () => {
        sseConnected = false;
        if (currentHealth) applyHealthUi(currentHealth);
        startFallbackPolling();
        if (es.readyState === EventSource.CLOSED && !sseReconnectTimer) {
          sseReconnectTimer = setTimeout(() => {
            sseReconnectTimer = null;
            connectSse();
          }, 5000);
        }
      };
    }

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        void refresh();
        if (!sseConnected && (!eventSource || eventSource.readyState === EventSource.CLOSED)) {
          connectSse();
        }
      }
    });

    void refresh();
    connectSse();
  </script>
</body>
</html>`;
}
