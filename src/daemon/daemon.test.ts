import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig } from "../config.js";
import { buildWavBuffer, parseWavFile } from "../audio/wav.js";
import { ClipStore } from "../store/clip-store.js";
import type {
  AudioPlayerAdapter,
  AudioPlayOptions,
  ClipRecord,
  DesktopPresenceAdapter,
  DesktopPresenceOptions,
  DesktopPresenceStatus,
  NotifierAdapter,
  NotifyOptions,
  NotifyResult,
  RexProbeAdapter,
  RexSpeakerStatus,
  SttAdapter,
  SttWorkerStatus,
  SynthesizeOptions,
  SynthesizeResult,
  TranscribeOptions,
  TranscribeResult,
  TtsAdapter,
  TtsWorkerStatus,
} from "../types.js";
import { VoiceDaemonClient } from "./client.js";
import { VoiceDaemonEngine } from "./engine.js";
import { VoiceHttpServer } from "./server.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeTts implements TtsAdapter {
  readonly name = "pocket-tts" as const;
  synthCalls: Array<{ text: string; voice?: string; outputPath: string }> = [];
  unloaded = false;
  payloadBytes: Buffer = Buffer.from("RIFF0123456789abcdefghijklmnopqrstuvwxyzWAVEdata0123456789");

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult> {
    this.synthCalls.push({ text, voice: opts.voice, outputPath: opts.outputPath });
    mkdirSync(dirname(opts.outputPath), { recursive: true });
    writeFileSync(opts.outputPath, this.payloadBytes);
    return {
      audioPath: opts.outputPath,
      durationMs: 250,
      mimeType: "audio/wav",
      backend: this.name,
    };
  }

  status(): TtsWorkerStatus {
    return {
      backend: this.name,
      warm: !this.unloaded,
      idleTimeoutMs: 60_000,
    };
  }

  async unload(): Promise<void> {
    this.unloaded = true;
  }
}

class FakePlayer implements AudioPlayerAdapter {
  playDelayMs = 25;
  activeCount = 0;
  maxConcurrent = 0;
  played: Array<{ audioPath: string; device?: string; duckLevel?: number }> = [];
  stoppedCount = 0;

  async play(audioPath: string, opts?: AudioPlayOptions): Promise<void> {
    this.activeCount += 1;
    if (this.activeCount > this.maxConcurrent) {
      this.maxConcurrent = this.activeCount;
    }
    this.played.push({ audioPath, device: opts?.device, duckLevel: opts?.duckLevel });

    try {
      await new Promise<void>((resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(new Error("aborted"));
          return;
        }
        const timer = setTimeout(resolve, this.playDelayMs);
        opts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    } finally {
      this.activeCount -= 1;
    }
  }

  stop(): void {
    this.stoppedCount += 1;
  }

  isPlaying(): boolean {
    return this.activeCount > 0;
  }
}

class FakeRexProbe implements RexProbeAdapter {
  status: RexSpeakerStatus = {
    available: true,
    ready: true,
    device: "Rex Speaker",
    streaming: false,
    playing: false,
  };
  deepLinkEnabled = true;

  async getSpeakerStatus(): Promise<RexSpeakerStatus> {
    return { ...this.status };
  }

  isWorkerPane(): boolean {
    return false;
  }

  buildSessionDeepLink(sessionId?: string, blockId?: string): string | undefined {
    if (!this.deepLinkEnabled || !sessionId) return undefined;
    return `rex://session/${sessionId}${blockId ? `?block=${blockId}` : ""}`;
  }
}

class FakePresenceProbe implements DesktopPresenceAdapter {
  status: DesktopPresenceStatus = {
    available: true,
    active: true,
    screenLocked: false,
    onConsole: true,
    idleSeconds: 5,
    reason: "active",
  };
  lastOptions?: number | DesktopPresenceOptions;

  async getStatus(opts?: number | DesktopPresenceOptions): Promise<DesktopPresenceStatus> {
    this.lastOptions = opts;
    return { ...this.status };
  }
}

class FakeStt implements SttAdapter {
  readonly name = "http" as const;
  calls: Array<{ size: number; opts?: TranscribeOptions }> = [];
  nextText = "deploy to staging";
  unloaded = false;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async transcribe(audio: Buffer, opts?: TranscribeOptions): Promise<TranscribeResult> {
    this.calls.push({ size: audio.length, opts });
    return {
      text: this.nextText,
      language: opts?.language ?? "en",
      durationMs: 1200,
      backend: this.name,
    };
  }

  status(): SttWorkerStatus {
    return {
      backend: this.name,
      warm: !this.unloaded,
      idleTimeoutMs: 60_000,
    };
  }

  async unload(): Promise<void> {
    this.unloaded = true;
  }
}

function makeSilentWav(durationMs = 100, sampleRate = 24_000): Buffer {
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const pcm = Buffer.alloc(frames * 2);
  return buildWavBuffer(pcm, { sampleRate, numChannels: 1, bitsPerSample: 16 });
}

class FakeNotifier implements NotifierAdapter {
  readonly name = "fake-ntfy";
  configured = true;
  notifications: Array<{ clip: ClipRecord; opts?: NotifyOptions }> = [];

  isConfigured(): boolean {
    return this.configured;
  }

  async notify(clip: ClipRecord, opts?: NotifyOptions): Promise<NotifyResult> {
    this.notifications.push({ clip, opts });
    return { sent: true, statusCode: 200 };
  }
}

function makeHarness(overrides?: { mode?: "off" | "on" | "auto"; reconnectPollIntervalMs?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "rex-voice-daemon-test-"));
  const config = defaultConfig(dir);
  config.port = 0;
  config.mode = overrides?.mode ?? "auto";
  config.audio.catchupOnRexReconnect = overrides?.reconnectPollIntervalMs !== undefined;
  config.ntfy.clipBaseUrl = "https://mac.tailnet.ts.net:47821";

  const store = new ClipStore(dir);
  const tts = new FakeTts();
  const player = new FakePlayer();
  const rexProbe = new FakeRexProbe();
  const notifier = new FakeNotifier();

  const engine = new VoiceDaemonEngine({
    config,
    store,
    tts,
    player,
    rexProbe,
    notifier,
    reconnectPollIntervalMs: overrides?.reconnectPollIntervalMs,
  });

  return {
    dir,
    config,
    store,
    tts,
    player,
    rexProbe,
    notifier,
    engine,
    cleanup: async () => {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("VoiceDaemonEngine", () => {
  it("plays 5 concurrent speak() calls strictly FIFO with zero overlap", async () => {
    const h = makeHarness({ mode: "on" });
    try {
      h.player.playDelayMs = 20;

      const responses = await Promise.all([
        h.engine.speak({ text: "One", source: "cli", agent: "claude" }),
        h.engine.speak({ text: "Two", source: "cli", agent: "codex" }),
        h.engine.speak({ text: "Three", source: "cli", agent: "pi" }),
        h.engine.speak({ text: "Four", source: "cli", agent: "agy" }),
        h.engine.speak({ text: "Five", source: "cli", agent: "claude" }),
      ]);

      await h.engine.waitForIdle();

      assert.equal(h.player.maxConcurrent, 1, "parallel agents must never overlap playback");
      assert.equal(h.player.played.length, 5);
      assert.deepEqual(
        h.player.played.map((p) => p.audioPath),
        responses.map((r) => r.clip.audioPath),
      );
      for (const r of responses) {
        assert.equal(h.store.get(r.clip.id)?.status, "played");
        assert.equal(h.store.get(r.clip.id)?.sink, "local");
      }
    } finally {
      await h.cleanup();
    }
  });

  it("deduplicates repeated hook turns with the same turnKey", async () => {
    const h = makeHarness({ mode: "on" });
    try {
      const first = await h.engine.speak({
        text: "Build finished",
        source: "hook",
        agent: "claude",
        turnKey: "claude-stop:s1:turn-99",
      });
      const second = await h.engine.speak({
        text: "Build finished",
        source: "hook",
        agent: "claude",
        turnKey: "claude-stop:s1:turn-99",
      });

      await h.engine.waitForIdle();

      assert.equal(first.skipped, undefined);
      assert.equal(second.deduped, true);
      assert.equal(second.skipped, true);
      assert.equal(second.clip.id, first.clip.id);
      assert.equal(h.tts.synthCalls.length, 1);
      assert.equal(h.player.played.length, 1);

      // Also deduplicate hook calls on the same blockId right after an MCP voice_reply
      const mcpReply = await h.engine.speak({
        text: "Done via MCP",
        source: "mcp",
        agent: "agy",
        blockId: "block:same-pane",
      });
      const hookFollowup = await h.engine.speak({
        text: "Sent a voice clip via MCP...",
        source: "hook",
        agent: "agy",
        blockId: "block:same-pane",
        turnKey: "agy-stop:conv-1:different-hash",
      });
      await h.engine.waitForIdle();
      assert.equal(mcpReply.skipped, undefined);
      assert.equal(hookFollowup.deduped, true);
      assert.equal(hookFollowup.skipped, true);
      assert.equal(hookFollowup.reason, "recent-mcp-reply");
    } finally {
      await h.cleanup();
    }
  });

  it("enforces mode matrix (off / auto / on / pane override / forceSpeak)", async () => {
    const h = makeHarness({ mode: "off" });
    try {
      // mode = off -> hook skipped
      const rOff = await h.engine.speak({ text: "Ignored", source: "hook", agent: "claude" });
      assert.equal(rOff.skipped, true);
      assert.equal(rOff.reason, "mode-off");

      // mode = auto + rexSpeaker not streaming + notifier unconfigured -> hook skipped
      h.engine.setMode("auto");
      h.rexProbe.status.streaming = false;
      h.notifier.configured = false;
      const rAutoIdle = await h.engine.speak({ text: "Idle auto", source: "hook", agent: "claude" });
      assert.equal(rAutoIdle.skipped, true);
      assert.equal(rAutoIdle.reason, "rex-speaker-not-streaming");

      // mode = auto + rexSpeaker not streaming + notifier configured -> archives unheard & notifies
      h.notifier.configured = true;
      const rAutoNotify = await h.engine.speak({ text: "Away alert", source: "hook", agent: "claude" });
      await h.engine.waitForIdle();
      assert.equal(rAutoNotify.skipped, undefined);
      assert.equal(h.store.get(rAutoNotify.clip.id)?.status, "unheard");
      assert.equal(h.notifier.notifications.length, 1);

      // pane override -> on for block "b1" speaks locally even when global mode is auto
      h.engine.setMode("on", "b1");
      const rPaneOn = await h.engine.speak({
        text: "Pane override",
        source: "hook",
        agent: "claude",
        blockId: "b1",
      });
      await h.engine.waitForIdle();
      assert.equal(rPaneOn.skipped, undefined);
      assert.equal(h.store.get(rPaneOn.clip.id)?.sink, "local");

      // mode = auto + rexSpeaker streaming -> plays to rex-speaker
      h.rexProbe.status.streaming = true;
      const rAutoLive = await h.engine.speak({
        text: "Live on phone",
        source: "hook",
        agent: "codex",
      });
      await h.engine.waitForIdle();
      assert.equal(rAutoLive.skipped, undefined);
      assert.equal(h.store.get(rAutoLive.clip.id)?.sink, "rex-speaker");
      assert.equal(h.player.played.at(-1)?.device, "Rex Speaker");
    } finally {
      await h.cleanup();
    }
  });

  it("marks clips unheard and fires notifier when away, but suppresses notifier when muted", async () => {
    const h = makeHarness({ mode: "auto" });
    try {
      h.rexProbe.status.streaming = false;

      // Direct HTTP speak in auto mode with no live sink -> unheard + notify using clipBaseUrl
      const away1 = await h.engine.speak({
        text: "Need your approval",
        source: "http",
        agent: "claude",
        sessionId: "sess-42",
        blockId: "blk-7",
      });
      await h.engine.waitForIdle();

      assert.equal(h.store.get(away1.clip.id)?.status, "unheard");
      assert.equal(h.store.get(away1.clip.id)?.sink, "unheard");
      assert.ok(h.store.get(away1.clip.id)?.notifiedAt);
      assert.equal(h.notifier.notifications.length, 1);
      assert.equal(
        h.notifier.notifications[0]?.opts?.clickUrl,
        `https://mac.tailnet.ts.net:47821/clips/${away1.clip.id}/audio`,
      );

      // Re-catching up while still offline must NOT send a duplicate notification
      await h.engine.catchup({ forceSpeak: false });
      await h.engine.waitForIdle();
      assert.equal(h.notifier.notifications.length, 1);

      // Without clipBaseUrl, clickUrl is omitted so tapping ntfy never opens a broken URL
      h.config.ntfy.clipBaseUrl = undefined;
      const away2 = await h.engine.speak({
        text: "Second update",
        source: "http",
        agent: "codex",
      });
      await h.engine.waitForIdle();
      assert.equal(h.notifier.notifications.length, 2);
      assert.equal(h.notifier.notifications[1]?.opts?.clickUrl, undefined);

      // When explicitly muted -> unheard, NO notification fired
      h.engine.setMuted(true);
      const mutedRes = await h.engine.speak({
        text: "Muted clip",
        source: "cli",
        agent: "cli",
      });
      await h.engine.waitForIdle();
      assert.equal(h.store.get(mutedRes.clip.id)?.status, "unheard");
      assert.equal(h.notifier.notifications.length, 2, "explicit mute must not fire notifier");
    } finally {
      await h.cleanup();
    }
  });

  it("replays archived clip without re-synthesizing and supports autoplay=false", async () => {
    const h = makeHarness({ mode: "on" });
    try {
      const saved = await h.engine.speak({
        text: "Archive only first",
        source: "cli",
        autoplay: false,
      });
      assert.equal(h.store.get(saved.clip.id)?.status, "played");
      assert.equal(h.store.get(saved.clip.id)?.sink, "none");
      assert.equal(h.tts.synthCalls.length, 1);
      assert.equal(h.player.played.length, 0);

      const replayed = h.engine.replay(saved.clip.id);
      assert.equal(replayed?.id, saved.clip.id);
      await h.engine.waitForIdle();

      assert.equal(h.tts.synthCalls.length, 1, "replay must NOT re-synthesize");
      assert.equal(h.player.played.length, 1);
      assert.equal(h.player.played[0]?.audioPath, saved.clip.audioPath);
    } finally {
      await h.cleanup();
    }
  });

  it("auto-catches up unheard clips when Rex Speaker reconnects", async () => {
    const h = makeHarness({ mode: "auto", reconnectPollIntervalMs: 30 });
    try {
      h.rexProbe.status.streaming = false;
      const res = await h.engine.speak({ text: "Missed while away", source: "http" });
      await h.engine.waitForIdle();
      assert.equal(h.store.get(res.clip.id)?.status, "unheard");

      // Simulate Rex Speaker reconnecting
      h.rexProbe.status.streaming = true;
      await sleep(90);
      await h.engine.waitForIdle();

      assert.equal(h.store.get(res.clip.id)?.status, "played");
      assert.equal(h.store.get(res.clip.id)?.sink, "rex-speaker");
    } finally {
      await h.cleanup();
    }
  });

  it("routes Auto mode using macOS desktop presence (Rex Speaker > active desktop > ntfy)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-presence-test-"));
    const configPath = join(dir, "config.json");
    const config = defaultConfig(dir);
    config.port = 0;
    config.mode = "auto";
    config.audio.desktopPresenceInAuto = true;

    const store = new ClipStore(dir);
    const tts = new FakeTts();
    const player = new FakePlayer();
    const rexProbe = new FakeRexProbe();
    const presenceProbe = new FakePresenceProbe();
    const notifier = new FakeNotifier();

    const engine = new VoiceDaemonEngine({
      config,
      configPath,
      store,
      tts,
      player,
      rexProbe,
      presenceProbe,
      notifier,
    });

    try {
      // 1. Active desktop, Rex Speaker idle -> plays locally on Mac
      const localRes = await engine.speak({ text: "At desk", source: "hook", agent: "agy" });
      await engine.waitForIdle();
      assert.equal(localRes.skipped, undefined);
      assert.equal(store.get(localRes.clip.id)?.sink, "local");
      assert.equal((await engine.health()).activeRoute, "local");

      // 2. Rex Speaker live beats active desktop -> plays on Rex Speaker
      rexProbe.status.streaming = true;
      const mobileRes = await engine.speak({ text: "On iPhone", source: "hook", agent: "agy" });
      await engine.waitForIdle();
      assert.equal(store.get(mobileRes.clip.id)?.sink, "rex-speaker");
      assert.equal((await engine.health()).activeRoute, "rex-speaker");

      // 3. Rex Speaker idle + Mac locked -> unheard + ntfy
      rexProbe.status.streaming = false;
      presenceProbe.status = {
        available: true,
        active: false,
        screenLocked: true,
        onConsole: true,
        idleSeconds: 2,
        reason: "screen-locked",
      };
      const awayRes = await engine.speak({ text: "Walked away", source: "hook", agent: "agy" });
      await engine.waitForIdle();
      assert.equal(store.get(awayRes.clip.id)?.status, "unheard");
      assert.equal(notifier.notifications.length, 1);
      assert.equal((await engine.health()).activeRoute, "ntfy");

      // 4. Live config update persists to disk & takes effect immediately
      engine.updateConfig({
        mode: "on",
        tts: { agentVoices: { agy: "marius" } },
        summarize: { url: "http://127.0.0.1:8000/v1", model: "qwen3-4b" },
      });
      assert.equal((await engine.health()).mode, "on");
      const persisted = JSON.parse(readFileSync(configPath, "utf8")) as {
        mode: string;
        tts: { agentVoices: Record<string, string> };
        summarize: { model: string };
      };
      assert.equal(persisted.mode, "on");
      assert.equal(persisted.tts.agentVoices.agy, "marius");
      assert.equal(persisted.summarize.model, "qwen3-4b");
    } finally {
      await engine.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("VoiceHttpServer", () => {
  it("serves health, speak, clips, HTTP Range 206 audio, playback routes, CORS, and mobile HTML", async () => {
    const h = makeHarness({ mode: "on" });
    const server = new VoiceHttpServer(h.engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      // CORS preflight
      const optRes = await fetch(`${server.baseUrl}/speak`, { method: "OPTIONS" });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("access-control-allow-origin"), "*");

      // GET / mobile HTML page
      const htmlRes = await fetch(`${server.baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("audioSession.type"), "mobile page should configure audioSession.type");
      assert.ok(html.includes('"transient"'), "mobile page should set transient audioSession");
      assert.ok(html.includes("<audio"), "mobile page should include inline audio element");

      // POST /speak
      const speakRes = await fetch(`${server.baseUrl}/speak`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "Hello via HTTP", agent: "claude", autoplay: false }),
      });
      assert.equal(speakRes.status, 200);
      const spoken = (await speakRes.json()) as { clip: ClipRecord; audioUrl: string };
      assert.ok(spoken.clip.id);
      assert.equal(spoken.audioUrl, `${server.baseUrl}/clips/${spoken.clip.id}/audio`);

      // GET /clips & GET /clips/:id
      const listRes = await fetch(`${server.baseUrl}/clips?limit=10`);
      const listData = (await listRes.json()) as { clips: ClipRecord[] };
      assert.equal(listData.clips.length, 1);

      const getRes = await fetch(`${server.baseUrl}/clips/${spoken.clip.id}`);
      const getData = (await getRes.json()) as { clip: ClipRecord };
      assert.equal(getData.clip.text, "Hello via HTTP");

      // HEAD /clips/:id/audio
      const headRes = await fetch(spoken.audioUrl, { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get("accept-ranges"), "bytes");
      assert.equal(Number(headRes.headers.get("content-length")), h.tts.payloadBytes.length);

      // GET /clips/:id/audio with Range: bytes=0-15 -> 206 Partial Content
      const rangeRes = await fetch(spoken.audioUrl, {
        headers: { Range: "bytes=0-15" },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
      assert.equal(
        rangeRes.headers.get("content-range"),
        `bytes 0-15/${h.tts.payloadBytes.length}`,
      );
      assert.equal(rangeRes.headers.get("content-length"), "16");
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(rangeBuf.length, 16);
      assert.deepEqual(rangeBuf, h.tts.payloadBytes.subarray(0, 16));

      // Full 200 GET /clips/:id/audio
      const fullRes = await fetch(spoken.audioUrl);
      assert.equal(fullRes.status, 200);
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.deepEqual(fullBuf, h.tts.payloadBytes);

      // Playback controls
      const muteRes = await fetch(`${server.baseUrl}/playback/mute`, { method: "POST" });
      assert.deepEqual(await muteRes.json(), { ok: true, muted: true });

      const unmuteRes = await fetch(`${server.baseUrl}/playback/unmute`, { method: "POST" });
      assert.deepEqual(await unmuteRes.json(), { ok: true, muted: false });

      const modeRes = await fetch(`${server.baseUrl}/playback/mode`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      assert.equal(((await modeRes.json()) as { mode: string }).mode, "auto");

      // GET /health
      const healthRes = await fetch(`${server.baseUrl}/health`);
      const health = (await healthRes.json()) as { ok: boolean; mode: string; port: number };
      assert.equal(health.ok, true);
      assert.equal(health.mode, "auto");
      assert.equal(health.port, server.port);

      // GET /config & POST /config
      const cfgRes = await fetch(`${server.baseUrl}/config`);
      const cfgData = (await cfgRes.json()) as { ok: boolean; config: { mode: string }; pocketVoices: string[] };
      assert.equal(cfgData.ok, true);
      assert.ok(cfgData.pocketVoices.includes("cosette"));

      const patchRes = await fetch(`${server.baseUrl}/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "on",
          summarize: { url: "http://127.0.0.1:8000/v1", model: "qwen3-4b" },
        }),
      });
      const patched = (await patchRes.json()) as { ok: boolean; config: { mode: string; summarize: { model: string } } };
      assert.equal(patched.ok, true);
      assert.equal(patched.config.mode, "on");
      assert.equal(patched.config.summarize.model, "qwen3-4b");

      // GET /models discovers models from an OpenAI-compatible server
      const mockLlm = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M",
                name: "Qwen3 4B Instruct",
                meta: { llamaswap: { aliases: ["qwen3-4b"] } },
              },
            ],
          }),
        );
      });
      await new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", () => resolve()));
      const llmPort = (mockLlm.address() as AddressInfo).port;
      try {
        const modelsRes = await fetch(
          `${server.baseUrl}/models?url=${encodeURIComponent(`http://127.0.0.1:${llmPort}/v1`)}`,
        );
        const modelsData = (await modelsRes.json()) as {
          ok: boolean;
          models: Array<{ id: string; aliases?: string[] }>;
        };
        assert.equal(modelsData.ok, true);
        assert.equal(modelsData.models.length, 1);
        assert.deepEqual(modelsData.models[0]?.aliases, ["qwen3-4b"]);
      } finally {
        await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
      }
    } finally {
      await server.stop();
      await h.cleanup();
      assert.equal(h.tts.unloaded, true);
    }
  });

  it("supports daemon-side condense + style, lead-in cue, and multi-voice segments in POST /speak", async () => {
    const h = makeHarness({ mode: "on" });
    h.tts.payloadBytes = makeSilentWav(120, 24_000);
    const server = new VoiceHttpServer(h.engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      const client = new VoiceDaemonClient({
        host: "127.0.0.1",
        port: server.port,
        dataDir: h.dir,
      });

      // 1. Condense + style: "alert"
      const rawMarkdown =
        "## Build Failed\n\n- Auth test suite failed in `/Users/dev/project/src/auth/login.test.ts`.\n- See `https://ci.example.com/runs/123` for logs.\n```ts\nthrow new Error('boom');\n```";
      const condensedRes = await client.speak({
        text: rawMarkdown,
        agent: "codex",
        condense: "always",
        style: "alert",
        autoplay: false,
      });
      assert.equal(condensedRes.clip.rawText, rawMarkdown);
      assert.ok(condensedRes.clip.text.length <= 180, "alert style should cap spoken length");
      assert.ok(!condensedRes.clip.text.includes("```"), "markdown fences must be stripped");
      assert.ok(!condensedRes.clip.text.includes("https://"), "URLs must be stripped");

      // 2. Lead-in cue stitched into valid PCM WAV
      const cueSpoken = await client.speak({
        text: "Tests passed",
        agent: "claude",
        cue: "success",
        autoplay: false,
      });
      assert.ok(cueSpoken.clip.audioPath);
      const stitchedWav = parseWavFile(readFileSync(cueSpoken.clip.audioPath!));
      assert.ok(stitchedWav, "stitched cue+speech clip should be valid WAV");
      // Cue (~280ms) + 120ms pause + 120ms speech => > 450ms
      assert.ok(
        (cueSpoken.clip.durationMs ?? 0) >= 450,
        `expected stitched duration >= 450ms, got ${cueSpoken.clip.durationMs}`,
      );

      // 3. Multi-voice segments without top-level text
      const segRes = await client.speak({
        text: "",
        agent: "dialogue",
        segments: [
          { text: "Hello from Alba.", voice: "alba", pauseMs: 100, cue: "info" },
          { text: "And hello from Marius.", voice: "marius", pauseMs: 0 },
        ],
        autoplay: false,
      });
      assert.equal(segRes.clip.text, "Hello from Alba. And hello from Marius.");
      const segSynthCalls = h.tts.synthCalls.slice(-2);
      assert.equal(segSynthCalls[0]?.voice, "alba");
      assert.equal(segSynthCalls[1]?.voice, "marius");
      assert.ok(segRes.clip.audioPath);
      const segWav = parseWavFile(readFileSync(segRes.clip.audioPath!));
      assert.ok(segWav, "stitched multi-segment clip should be valid WAV");
    } finally {
      await server.stop();
      await h.cleanup();
    }
  });

  it("handles replaceKey coalescing, ttlMs expiration, and urgent priority interruption", async () => {
    const h = makeHarness({ mode: "on" });
    try {
      h.player.playDelayMs = 80;

      // Start clip 1 playing (blocks queue for 80ms)
      const c1 = await h.engine.speak({ text: "First clip", source: "cli", agent: "claude" });
      await sleep(10);

      // Queue two clips with the same replaceKey: second replaces first in place
      const stale = await h.engine.speak({
        text: "Progress 10 percent",
        source: "cli",
        agent: "claude",
        replaceKey: "build-progress",
      });
      const fresh = await h.engine.speak({
        text: "Progress 90 percent",
        source: "cli",
        agent: "claude",
        replaceKey: "build-progress",
      });

      // Queue an expiring clip with very short ttlMs (expires before c1 + fresh finish)
      const expiring = await h.engine.speak({
        text: "Stale heartbeat",
        source: "cli",
        agent: "claude",
        ttlMs: 15,
      });

      await h.engine.waitForIdle();

      assert.equal(h.store.get(stale.clip.id)?.status, "played");
      assert.equal(h.store.get(stale.clip.id)?.sink, "none");
      assert.equal(h.store.get(fresh.clip.id)?.status, "played");
      assert.equal(h.store.get(fresh.clip.id)?.sink, "local");
      assert.equal(h.store.get(expiring.clip.id)?.status, "unheard");
      assert.equal(h.store.get(expiring.clip.id)?.sink, "unheard");
      assert.equal(h.notifier.notifications.length, 0, "expired clips must not trigger ntfy");

      const playedPaths = h.player.played.map((p) => p.audioPath);
      assert.ok(c1.clip.audioPath && playedPaths.includes(c1.clip.audioPath));
      assert.ok(stale.clip.audioPath && !playedPaths.includes(stale.clip.audioPath), "superseded clip must not be played");
      assert.ok(fresh.clip.audioPath && playedPaths.includes(fresh.clip.audioPath));
      assert.ok(expiring.clip.audioPath && !playedPaths.includes(expiring.clip.audioPath), "expired clip must not be played");

      // Urgent priority interrupts a currently playing lower-priority clip and breaks through auto mode
      h.engine.setMode("auto");
      h.player.playDelayMs = 150;
      const ambient = await h.engine.speak({
        text: "Long ambient read",
        source: "cli",
        priority: "ambient",
      });
      await sleep(15);
      const urgent = await h.engine.speak({
        text: "Production alert!",
        source: "http",
        priority: "urgent",
      });
      await h.engine.waitForIdle();

      assert.ok(h.player.stoppedCount >= 1, "urgent clip should interrupt lower-priority playback");
      assert.equal(h.store.get(ambient.clip.id)?.status, "played");
      assert.equal(h.store.get(urgent.clip.id)?.status, "played");
      assert.equal(h.store.get(urgent.clip.id)?.sink, "local");
    } finally {
      await h.cleanup();
    }
  });

  it("supports POST /cue (idle playback, busy guard, and validation)", async () => {
    const h = makeHarness({ mode: "on" });
    const server = new VoiceHttpServer(h.engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      const client = new VoiceDaemonClient({
        host: "127.0.0.1",
        port: server.port,
        dataDir: h.dir,
      });

      // Invalid cue -> 400
      const badRes = await fetch(`${server.baseUrl}/cue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cue: "airhorn" }),
      });
      assert.equal(badRes.status, 400);

      // Valid cue when idle -> plays
      const okCue = await client.playCue({ cue: "done" });
      assert.equal(okCue.ok, true);
      assert.equal(okCue.played, true);
      assert.equal(okCue.sink, "local");
      assert.equal(h.player.played.length, 1);

      // Cue while speech is actively playing -> returns busy without interrupting speech
      h.player.playDelayMs = 100;
      await h.engine.speak({ text: "Speaking now", source: "cli" });
      await sleep(15);
      const busyCue = await client.playCue({ cue: "info" });
      assert.equal(busyCue.ok, true);
      assert.equal(busyCue.played, false);
      assert.equal(busyCue.reason, "busy");
      await h.engine.waitForIdle();
    } finally {
      await server.stop();
      await h.cleanup();
    }
  });

  it("supports POST /briefing, POST /read, and GET /feed.xml", async () => {
    const h = makeHarness({ mode: "auto" });
    h.tts.payloadBytes = makeSilentWav(100, 24_000);
    const server = new VoiceHttpServer(h.engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      const client = new VoiceDaemonClient({
        host: "127.0.0.1",
        port: server.port,
        dataDir: h.dir,
      });

      // Empty briefing -> no-clips
      const emptyBrief = await client.briefing();
      assert.equal(emptyBrief.ok, true);
      assert.equal(emptyBrief.includedClipIds.length, 0);
      assert.equal(emptyBrief.reason, "no-clips");

      // Create two unheard clips while away
      const u1 = await client.speak({
        text: "Finished auth refactor.",
        agent: "claude",
        cwd: "/Users/dev/api",
      });
      const u2 = await client.speak({
        text: "UI tests are green.",
        agent: "codex",
        cwd: "/Users/dev/web",
      });
      await h.engine.waitForIdle();
      assert.equal(h.store.get(u1.clip.id)?.status, "unheard");
      assert.equal(h.store.get(u2.clip.id)?.status, "unheard");

      // Generate briefing and mark unheard clips as heard
      const briefRes = await client.briefing({ autoplay: false });
      assert.equal(briefRes.ok, true);
      assert.equal(briefRes.includedClipIds.length, 2);
      assert.deepEqual(briefRes.includedClipIds, [u1.clip.id, u2.clip.id]);
      assert.equal(briefRes.markedHeard, 2);
      assert.equal(briefRes.clip?.kind, "briefing");
      assert.equal(h.store.get(u1.clip.id)?.status, "played");
      assert.equal(h.store.get(u2.clip.id)?.status, "played");

      // POST /read with markdown document from filePath
      const docPath = join(h.dir, "release-notes.md");
      writeFileSync(
        docPath,
        "# Release Notes\n\nFirst paragraph with **bold** text and [a link](https://example.com).\n\nSecond paragraph explaining the rollout plan clearly.",
        "utf8",
      );
      const readRes = await client.read({
        filePath: docPath,
        title: "Release Notes",
        autoplay: false,
      });
      assert.equal(readRes.ok, true);
      assert.equal(readRes.clip.kind, "read");
      assert.equal(readRes.clip.priority, "ambient");
      assert.ok(readRes.chunkCount >= 1);

      // GET /clips?kind=read filters properly
      const readClips = await client.listClips({ kind: "read" });
      assert.equal(readClips.length, 1);
      assert.equal(readClips[0]?.id, readRes.clip.id);

      // GET /feed.xml returns valid RSS podcast XML
      const feedRes = await fetch(`${server.baseUrl}/feed.xml?kind=briefing`);
      assert.equal(feedRes.status, 200);
      assert.ok(feedRes.headers.get("content-type")?.includes("application/rss+xml"));
      const xml = await feedRes.text();
      assert.ok(xml.includes("<rss version=\"2.0\""));
      assert.ok(xml.includes(`<guid isPermaLink="false">${briefRes.clip!.id}</guid>`));
      assert.ok(!xml.includes(`<guid isPermaLink="false">${readRes.clip.id}</guid>`));
      assert.ok(
        xml.includes(`https://mac.tailnet.ts.net:47821/clips/${briefRes.clip!.id}/audio`),
      );
    } finally {
      await server.stop();
      await h.cleanup();
    }
  });

  it("supports POST /ask, /prompts, /prompts/:id/respond (wait:true & ntfy action buttons)", async () => {
    const h = makeHarness({ mode: "auto" });
    const server = new VoiceHttpServer(h.engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      const client = new VoiceDaemonClient({
        host: "127.0.0.1",
        port: server.port,
        dataDir: h.dir,
      });

      // Away mode: ask without waiting -> fires ntfy with action buttons
      const ask1 = await client.ask({
        question: "Deploy release 2.4 to production?",
        choices: ["Approve", "Reject", "Later", "IgnoredFourth"],
        agent: "claude",
      });
      await h.engine.waitForIdle();

      assert.equal(ask1.ok, true);
      assert.equal(ask1.prompt.status, "pending");
      assert.ok(ask1.clip?.id);
      assert.equal(ask1.prompt.clipId, ask1.clip?.id);
      assert.equal(h.notifier.notifications.length, 1);
      const actions = h.notifier.notifications[0]?.opts?.actions;
      assert.equal(actions?.length, 3, "ntfy supports up to 3 action buttons");
      assert.equal(
        actions?.[0]?.url,
        `https://mac.tailnet.ts.net:47821/prompts/${ask1.prompt.id}/respond`,
      );
      assert.equal(actions?.[0]?.method, "POST");
      assert.deepEqual(JSON.parse(actions?.[0]?.body ?? "{}"), {
        answer: "Approve",
        answeredBy: "ntfy",
      });

      // List & get pending prompts
      const pending = await client.listPrompts({ status: "pending" });
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.id, ask1.prompt.id);
      assert.equal((await client.health())?.pendingPrompts, 1);

      const fetched = await client.getPrompt(ask1.prompt.id);
      assert.equal(fetched?.question, "Deploy release 2.4 to production?");

      // Respond via plain text body
      const textResp = await fetch(`${server.baseUrl}/prompts/${ask1.prompt.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "Approve",
      });
      assert.equal(textResp.status, 200);
      const textRespData = (await textResp.json()) as { ok: boolean; prompt: { status: string; answer: string } };
      assert.equal(textRespData.prompt.status, "answered");
      assert.equal(textRespData.prompt.answer, "Approve");

      // Duplicate respond -> 409 Conflict
      const dupResp = await fetch(`${server.baseUrl}/prompts/${ask1.prompt.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: "Reject" }),
      });
      assert.equal(dupResp.status, 409);

      // Unknown prompt -> 404
      const missingResp = await fetch(`${server.baseUrl}/prompts/does-not-exist/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: "Yes" }),
      });
      assert.equal(missingResp.status, 404);

      // wait: true blocks until /prompts/:id/respond resolves it
      const askPromise = client.ask({
        question: "Run database migration now?",
        choices: ["Yes", "No"],
        timeoutMs: 5000,
        wait: true,
        forceSpeak: true,
      });

      await sleep(30);
      const waitingPrompts = await client.listPrompts({ status: "pending" });
      assert.equal(waitingPrompts.length, 1);
      await client.respondPrompt(waitingPrompts[0]!.id, "Yes", "cli");

      const askResolved = await askPromise;
      assert.equal(askResolved.prompt.status, "answered");
      assert.equal(askResolved.prompt.answer, "Yes");
      assert.equal(askResolved.prompt.answeredBy, "cli");
      await h.engine.waitForIdle();
    } finally {
      await server.stop();
      await h.cleanup();
    }
  });

  it("supports GET /presence, GET /events SSE stream, and POST /transcribe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-wave2-test-"));
    const config = defaultConfig(dir);
    config.port = 0;
    config.mode = "auto";
    config.audio.suppressDuringMicUse = true;

    const store = new ClipStore(dir);
    const tts = new FakeTts();
    const stt = new FakeStt();
    const player = new FakePlayer();
    const rexProbe = new FakeRexProbe();
    const presenceProbe = new FakePresenceProbe();
    const notifier = new FakeNotifier();

    const engine = new VoiceDaemonEngine({
      config,
      store,
      tts,
      stt,
      player,
      rexProbe,
      presenceProbe,
      notifier,
    });
    const server = new VoiceHttpServer(engine, { host: "127.0.0.1", port: 0 });
    await server.start();

    try {
      const client = new VoiceDaemonClient({
        host: "127.0.0.1",
        port: server.port,
        dataDir: dir,
      });

      // GET /presence passes suppressDuringMicUse + idleThresholdSec to presenceProbe
      const pres = await client.presence();
      assert.equal(pres.ok, true);
      assert.equal(pres.activeRoute, "local");
      assert.deepEqual(presenceProbe.lastOptions, {
        idleThresholdSec: config.audio.desktopIdleThresholdSec,
        suppressDuringMicUse: true,
      });

      // Health includes stt status
      const health = await client.health();
      assert.equal(health?.stt?.backend, "http");
      assert.equal(health?.stt?.warm, true);

      // GET /events SSE receives initial snapshot + live events
      const sseController = new AbortController();
      const sseRes = await fetch(`${server.baseUrl}/events`, {
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const receivedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];

      const readUntil = async (predicate: () => boolean, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate() && Date.now() < deadline) {
          const { value, done } = await Promise.race([
            reader.read(),
            sleep(50).then(() => ({ value: undefined, done: false })),
          ]);
          if (done) break;
          if (value) {
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split("\n\n");
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
              const eventLine = block.split("\n").find((l) => l.startsWith("event: "));
              const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
              if (eventLine && dataLine) {
                receivedEvents.push({
                  event: eventLine.slice("event: ".length).trim(),
                  data: JSON.parse(dataLine.slice("data: ".length)) as Record<string, unknown>,
                });
              }
            }
          }
        }
      };

      await readUntil(() => receivedEvents.some((e) => e.event === "snapshot"));
      assert.ok(receivedEvents.some((e) => e.event === "snapshot"));

      // Trigger clip.created + cue.played + route.changed
      const spoken = await client.speak({
        text: "Event stream test",
        blockId: "blk-sse-1",
        autoplay: false,
      });
      await client.playCue({ cue: "info" });
      await client.mute();

      await readUntil(
        () =>
          receivedEvents.some((e) => e.event === "clip.created") &&
          receivedEvents.some((e) => e.event === "cue.played") &&
          receivedEvents.some((e) => e.event === "route.changed"),
      );
      assert.ok(receivedEvents.some((e) => e.event === "clip.created"));
      assert.ok(receivedEvents.some((e) => e.event === "cue.played"));
      assert.ok(receivedEvents.some((e) => e.event === "route.changed"));

      sseController.abort();
      await reader.cancel().catch(() => {});

      // POST /transcribe via JSON audioBase64 + replyToClipId
      const wavBuf = makeSilentWav(100, 16_000);
      const txJson = await client.transcribe(wavBuf.toString("base64"), {
        mimeType: "audio/wav",
        language: "en",
        replyToClipId: spoken.clip.id,
      });
      assert.equal(txJson.ok, true);
      assert.equal(txJson.text, "deploy to staging");
      assert.equal(txJson.repliedToBlockId, "blk-sse-1");
      assert.equal(stt.calls.length, 1);

      // POST /transcribe via raw binary body
      stt.nextText = "raw binary voice note";
      const txBinRes = await fetch(
        `${server.baseUrl}/transcribe?language=en&blockId=blk-raw-2`,
        {
          method: "POST",
          headers: { "Content-Type": "audio/wav" },
          body: new Uint8Array(wavBuf),
        },
      );
      assert.equal(txBinRes.status, 200);
      const txBin = (await txBinRes.json()) as {
        ok: boolean;
        text: string;
        repliedToBlockId?: string;
      };
      assert.equal(txBin.ok, true);
      assert.equal(txBin.text, "raw binary voice note");
      assert.equal(txBin.repliedToBlockId, "blk-raw-2");
    } finally {
      await server.stop();
      await engine.shutdown();
      assert.equal(stt.unloaded, true, "engine.shutdown() must unload STT");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies per-project .rex-voice.json overrides for mode, voices, cue, pronunciations, and persistRawText", async () => {
    const h = makeHarness({ mode: "auto" });
    const projRoot = mkdtempSync(join(tmpdir(), "rex-voice-proj-e2e-"));
    const projSub = join(projRoot, "packages", "api");
    mkdirSync(projSub, { recursive: true });
    mkdirSync(join(projRoot, ".git"), { recursive: true });
    writeFileSync(
      join(projRoot, ".rex-voice.json"),
      JSON.stringify({
        mode: "on",
        voice: "fantine",
        agentVoices: { claude: "cosette" },
        cue: "done",
        pronunciations: { k8s: "Kubernetes", "rex-voice": "rex voice" },
        persistRawText: false,
      }),
      "utf8",
    );

    try {
      h.config.audio.announceSource = "never";
      h.rexProbe.status.streaming = false;
      h.tts.payloadBytes = makeSilentWav(100, 24_000);

      // 1. Project mode=on overrides global auto+away; voice uses agentVoices[claude];
      //    cue=done is prepended (merged WAV > 100ms); pronunciations applied; rawText stripped.
      const res = await h.engine.speak({
        text: "Deployed rex-voice to k8s.",
        rawText: "SECRET RAW PROMPT TEXT",
        agent: "claude",
        source: "hook",
        cwd: projSub,
      });
      await h.engine.waitForIdle();

      const stored = h.store.get(res.clip.id);
      assert.equal(stored?.status, "played");
      assert.equal(stored?.sink, "local");
      assert.equal(stored?.voice, "cosette");
      assert.equal(stored?.rawText, undefined);
      assert.ok((stored?.durationMs ?? 0) > 100, "project cue=done should be concatenated");
      assert.equal(h.tts.synthCalls.at(-1)?.text, "Deployed rex voice to Kubernetes.");
      assert.equal(h.tts.synthCalls.at(-1)?.voice, "cosette");

      // 2. Project default voice applies for agents not in project agentVoices; segments get pronunciations.
      const segRes = await h.engine.speak({
        text: "",
        agent: "codex",
        source: "mcp",
        cwd: projSub,
        autoplay: false,
        segments: [{ text: "Checking k8s cluster." }],
      });
      assert.equal(segRes.clip.voice, "fantine");
      assert.equal(h.tts.synthCalls.at(-1)?.text, "Checking Kubernetes cluster.");
      assert.equal(h.tts.synthCalls.at(-1)?.voice, "fantine");

      // 3. Pane override beats project mode; forceSpeak beats pane override.
      h.engine.setMode("off", "pane-quiet");
      const skipped = await h.engine.speak({
        text: "Should skip",
        agent: "claude",
        source: "hook",
        blockId: "pane-quiet",
        cwd: projSub,
      });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, "mode-off");

      const forced = await h.engine.speak({
        text: "Must play",
        agent: "claude",
        source: "hook",
        blockId: "pane-quiet",
        cwd: projSub,
        forceSpeak: true,
      });
      await h.engine.waitForIdle();
      assert.equal(forced.skipped, undefined);
      assert.equal(h.store.get(forced.clip.id)?.sink, "local");

      // 4. playCue honors project mode=on and pane override beats it.
      const cueOk = await h.engine.playCue({ cue: "info", cwd: projSub });
      assert.equal(cueOk.played, true);
      assert.equal(cueOk.sink, "local");

      const cueBlocked = await h.engine.playCue({
        cue: "info",
        blockId: "pane-quiet",
        cwd: projSub,
      });
      assert.equal(cueBlocked.played, false);
      assert.equal(cueBlocked.reason, "mode-off");

      // 5. Failed clip also strips rawText when persistRawText=false.
      const origSynth = h.tts.synthesize.bind(h.tts);
      h.tts.synthesize = async () => {
        throw new Error("synth boom");
      };
      await assert.rejects(() =>
        h.engine.speak({
          text: "Will fail",
          rawText: "DO NOT PERSIST",
          agent: "claude",
          source: "mcp",
          cwd: projSub,
        }),
      );
      h.tts.synthesize = origSynth;
      const failed = h.store.list({ status: "failed" });
      assert.equal(failed.length, 1);
      assert.equal(failed[0]?.rawText, undefined);
    } finally {
      await h.cleanup();
      rmSync(projRoot, { recursive: true, force: true });
    }
  });

  it("ducks other audio on local playback only and honors config updates", async () => {
    const h = makeHarness({ mode: "on" });
    try {
      // 1. Default local playback passes duckLevel 0.25.
      await h.engine.speak({ text: "Local speech default duck", agent: "claude", source: "mcp" });
      await h.engine.waitForIdle();
      assert.equal(h.player.played.at(-1)?.duckLevel, 0.25);

      // 2. Custom duckLevel via updateConfig.
      h.engine.updateConfig({ audio: { duckLevel: 0.1 } });
      await h.engine.speak({ text: "Local speech strong duck", agent: "claude", source: "mcp" });
      await h.engine.waitForIdle();
      assert.equal(h.player.played.at(-1)?.duckLevel, 0.1);

      // 3. Disabling duckOtherAudio omits duckLevel.
      h.engine.updateConfig({ audio: { duckOtherAudio: false } });
      await h.engine.speak({ text: "Local speech no duck", agent: "claude", source: "mcp" });
      await h.engine.waitForIdle();
      assert.equal(h.player.played.at(-1)?.duckLevel, undefined);

      // 4. Rex Speaker playback never passes duckLevel even when duckOtherAudio is true.
      h.engine.updateConfig({ audio: { duckOtherAudio: true, duckLevel: 0.2 } });
      h.rexProbe.status.streaming = true;
      await h.engine.speak({ text: "Remote speech no duck", agent: "claude", source: "mcp" });
      await h.engine.waitForIdle();
      assert.equal(h.player.played.at(-1)?.device, "Rex Speaker");
      assert.equal(h.player.played.at(-1)?.duckLevel, undefined);
    } finally {
      await h.cleanup();
    }
  });
});
