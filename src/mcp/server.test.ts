import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type {
  AskRequest,
  AskResponse,
  BriefingRequest,
  BriefingResponse,
  ClipRecord,
  CueRequest,
  CueResponse,
  DaemonHealth,
  PresenceSnapshot,
  PromptRecord,
  PromptStatus,
  ReadRequest,
  ReadResponse,
  SpeakRequest,
  SpeakResponse,
  VoiceMode,
} from "../types.js";
import { VoiceMcpServer, type McpDaemonClient } from "./server.js";

function createFakeDaemon(): {
  daemon: McpDaemonClient;
  spoke: SpeakRequest[];
  cues: CueRequest[];
  briefings: BriefingRequest[];
  reads: ReadRequest[];
  asks: AskRequest[];
  promptFilters: Array<{ status?: PromptStatus; limit?: number }>;
  promptResponses: Array<{ id: string; answer: string; answeredBy?: string }>;
  modeChanges: Array<{ mode: VoiceMode; blockId?: string }>;
} {
  const spoke: SpeakRequest[] = [];
  const cues: CueRequest[] = [];
  const briefings: BriefingRequest[] = [];
  const reads: ReadRequest[] = [];
  const asks: AskRequest[] = [];
  const promptFilters: Array<{ status?: PromptStatus; limit?: number }> = [];
  const promptResponses: Array<{ id: string; answer: string; answeredBy?: string }> = [];
  const modeChanges: Array<{ mode: VoiceMode; blockId?: string }> = [];
  let muted = false;
  let mode: VoiceMode = "auto";

  const clips: ClipRecord[] = [
    {
      id: "clip-1",
      createdAt: new Date().toISOString(),
      agent: "claude",
      host: "test",
      text: "Previous clip",
      mimeType: "audio/wav",
      status: "played",
    },
  ];

  const prompts: PromptRecord[] = [
    {
      id: "prompt-1",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      question: "Deploy to production?",
      choices: ["Yes", "No"],
      agent: "claude",
      status: "pending",
    },
  ];

  const daemon: McpDaemonClient = {
    async health(): Promise<DaemonHealth> {
      return {
        ok: true,
        pid: 1234,
        uptimeMs: 1000,
        mode,
        muted,
        paneModes: {},
        queueLength: 0,
        unheardCount: 0,
        tts: { backend: "pocket-tts", warm: true, idleTimeoutMs: 180_000 },
        rexSpeaker: { available: true, ready: true, streaming: false, playing: false },
        dataDir: "/tmp/rex-voice",
        port: 47821,
      };
    },
    async presence(): Promise<PresenceSnapshot & { ok: boolean }> {
      return {
        ok: true,
        rexSpeaker: { available: true, ready: true, streaming: false, playing: false },
        desktopPresence: {
          available: true,
          active: true,
          screenLocked: false,
          onConsole: true,
          micInUse: false,
          reason: "active",
        },
        activeRoute: "local",
        mode,
        muted,
      };
    },
    async speak(req: SpeakRequest): Promise<SpeakResponse> {
      spoke.push(req);
      const clip: ClipRecord = {
        id: `clip-${clips.length + 1}`,
        createdAt: new Date().toISOString(),
        agent: req.agent ?? "agent",
        host: "test",
        text: req.text || (req.segments ?? []).map((s) => s.text).join(" "),
        mimeType: "audio/wav",
        status: "queued",
        source: req.source,
        priority: req.priority,
        replaceKey: req.replaceKey,
      };
      clips.unshift(clip);
      return { clip, audioUrl: `http://127.0.0.1:47821/clips/${clip.id}/audio` };
    },
    async playCue(req: CueRequest): Promise<CueResponse> {
      cues.push(req);
      return { ok: true, cue: req.cue, played: true, sink: "local" };
    },
    async briefing(req: BriefingRequest = {}): Promise<BriefingResponse> {
      briefings.push(req);
      const clip: ClipRecord = {
        id: `clip-${clips.length + 1}`,
        createdAt: new Date().toISOString(),
        agent: "briefing",
        host: "test",
        text: "Recap of 1 clip.",
        mimeType: "audio/wav",
        status: "queued",
        kind: "briefing",
      };
      clips.unshift(clip);
      return {
        ok: true,
        clip,
        audioUrl: `http://127.0.0.1:47821/clips/${clip.id}/audio`,
        includedClipIds: ["clip-1"],
        markedHeard: req.markHeard === false ? 0 : 1,
      };
    },
    async read(req: ReadRequest): Promise<ReadResponse> {
      reads.push(req);
      const clip: ClipRecord = {
        id: `clip-${clips.length + 1}`,
        createdAt: new Date().toISOString(),
        agent: req.agent ?? "reader",
        host: "test",
        text: req.text ?? req.filePath ?? "segments",
        title: req.title,
        mimeType: "audio/wav",
        status: "queued",
        kind: "read",
      };
      clips.unshift(clip);
      return {
        ok: true,
        clip,
        audioUrl: `http://127.0.0.1:47821/clips/${clip.id}/audio`,
        chunkCount: req.segments?.length ?? 2,
      };
    },
    async ask(req: AskRequest): Promise<AskResponse> {
      asks.push(req);
      const prompt: PromptRecord = {
        id: `prompt-${prompts.length + 1}`,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + (req.timeoutMs ?? 120_000)).toISOString(),
        question: req.question,
        choices: req.choices,
        agent: req.agent ?? "agent",
        sessionId: req.sessionId,
        blockId: req.blockId,
        cwd: req.cwd,
        status: req.wait ? "answered" : "pending",
        ...(req.wait ? { answer: req.choices?.[0] ?? "ok", answeredBy: "test" } : {}),
      };
      prompts.unshift(prompt);
      return { ok: true, prompt };
    },
    async listPrompts(filter = {}) {
      promptFilters.push(filter);
      return filter.status ? prompts.filter((p) => p.status === filter.status) : prompts;
    },
    async respondPrompt(id: string, answer: string, answeredBy?: string) {
      promptResponses.push({ id, answer, answeredBy });
      const target = prompts.find((p) => p.id === id) ?? prompts[0]!;
      const updated: PromptRecord = {
        ...target,
        id,
        status: "answered",
        answer,
        answeredBy,
        answeredAt: new Date().toISOString(),
      };
      return { ok: true, prompt: updated };
    },
    async listClips() {
      return clips;
    },
    async replay(clipId?: string) {
      return { ok: true, clip: clips.find((c) => c.id === clipId) ?? clips[0] };
    },
    async stop() {
      return { ok: true, stopped: true, cleared: 0 };
    },
    async skip() {
      return { ok: true, skipped: false };
    },
    async mute() {
      muted = true;
      return { ok: true, muted };
    },
    async unmute() {
      muted = false;
      return { ok: true, muted };
    },
    async setMode(nextMode: VoiceMode, blockId?: string) {
      mode = nextMode;
      modeChanges.push({ mode: nextMode, blockId });
      return { ok: true, mode, paneModes: blockId ? { [blockId]: nextMode } : {} };
    },
    async catchup() {
      return { ok: true, queued: 1, clipIds: ["clip-1"] };
    },
  };

  return {
    daemon,
    spoke,
    cues,
    briefings,
    reads,
    asks,
    promptFilters,
    promptResponses,
    modeChanges,
  };
}

function readNextNewlineJson(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let acc = "";
    const onData = (chunk: Buffer | string) => {
      acc += chunk.toString();
      const idx = acc.indexOf("\n");
      if (idx >= 0) {
        stream.off("data", onData);
        const line = acc.slice(0, idx).trim();
        const rest = acc.slice(idx + 1);
        if (rest.length > 0) stream.unshift(Buffer.from(rest, "utf8"));
        try {
          resolve(JSON.parse(line) as Record<string, unknown>);
        } catch (err) {
          reject(err);
        }
      }
    };
    stream.on("data", onData);
  });
}

function readNextContentLengthJson(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buf: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer | string) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      const sep = buf.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const header = buf.subarray(0, sep).toString("latin1");
      const match = /content-length:\s*(\d+)/i.exec(header);
      if (!match) {
        stream.off("data", onData);
        reject(new Error(`Missing Content-Length header: ${header}`));
        return;
      }
      const len = Number(match[1]);
      const bodyStart = sep + 4;
      if (buf.length < bodyStart + len) return;
      stream.off("data", onData);
      const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
      const rest = buf.subarray(bodyStart + len);
      if (rest.length > 0) stream.unshift(rest);
      try {
        resolve(JSON.parse(body) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    };
    stream.on("data", onData);
  });
}

describe("VoiceMcpServer", () => {
  it("handles newline-delimited JSON-RPC initialize, ping, tools/list, and tools/call", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const { daemon, spoke, modeChanges } = createFakeDaemon();

    const server = new VoiceMcpServer({
      daemon,
      input,
      output,
      env: { REX_SESSION: "sess-9", REX_BLOCK: "pane-3" },
      cwd: "/tmp/repo",
    });
    server.start();

    try {
      // initialize
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05" },
        })}\n`,
      );
      const initRes = await readNextNewlineJson(output);
      assert.equal(initRes.id, 1);
      assert.equal((initRes.result as { serverInfo: { name: string } }).serverInfo.name, "rex-voice");

      // notifications/initialized (should emit NO response) + ping
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
      const pingRes = await readNextNewlineJson(output);
      assert.equal(pingRes.id, 2);
      assert.deepEqual(pingRes.result, {});

      // tools/list
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      const listRes = await readNextNewlineJson(output);
      const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
      assert.deepEqual(
        tools.map((t) => t.name),
        ["voice_reply", "voice_cue", "voice_briefing", "voice_ask", "voice_read", "voice_control"],
      );

      // tools/call voice_reply
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "voice_reply",
            arguments: { text: "Deploy succeeded.", agent: "claude", priority: "high" },
          },
        })}\n`,
      );
      const replyRes = await readNextNewlineJson(output);
      assert.equal(replyRes.id, 4);
      assert.equal(spoke.length, 1);
      assert.equal(spoke[0]?.source, "mcp");
      assert.equal(spoke[0]?.text, "Deploy succeeded.");
      assert.equal(spoke[0]?.priority, "high");
      assert.equal(spoke[0]?.sessionId, "sess-9");
      assert.equal(spoke[0]?.blockId, "pane-3");

      // tools/call voice_control mode
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "voice_control",
            arguments: { action: "mode", mode: "on" },
          },
        })}\n`,
      );
      const ctrlRes = await readNextNewlineJson(output);
      assert.equal(ctrlRes.id, 5);
      assert.deepEqual(modeChanges, [{ mode: "on", blockId: "pane-3" }]);

      // Unknown method -> -32601
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "no/such" })}\n`);
      const errRes = await readNextNewlineJson(output);
      assert.equal((errRes.error as { code: number }).code, -32601);
    } finally {
      server.stop();
      input.end();
      output.end();
    }
  });

  it("supports Content-Length framed JSON-RPC roundtrips", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const { daemon } = createFakeDaemon();

    const server = new VoiceMcpServer({ daemon, input, output });
    server.start();

    try {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: "cl-1",
        method: "tools/call",
        params: { name: "voice_control", arguments: { action: "status" } },
      });
      input.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);

      const res = await readNextContentLengthJson(output);
      assert.equal(res.id, "cl-1");
      const contentText = (res.result as { content: Array<{ text: string }> }).content[0]?.text;
      assert.ok(contentText);
      const health = JSON.parse(contentText) as DaemonHealth;
      assert.equal(health.ok, true);
    } finally {
      server.stop();
      input.end();
      output.end();
    }
  });

  it("supports extended voice_reply fields, segments, new tools, and presence/prompts control", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const {
      daemon,
      spoke,
      cues,
      briefings,
      reads,
      asks,
      promptFilters,
      promptResponses,
    } = createFakeDaemon();

    const server = new VoiceMcpServer({
      daemon,
      input,
      output,
      env: { REX_SESSION: "sess-42", REX_BLOCK: "pane-7" },
      cwd: "/tmp/project",
    });
    server.start();

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })}\n`,
      );
      return readNextNewlineJson(output);
    };

    try {
      // Extended voice_reply with priority, condense, style, cue, replaceKey, ttlMs
      const r1 = await callTool(10, "voice_reply", {
        text: "Build failed on CI.",
        priority: "urgent",
        condense: "always",
        style: "alert",
        cue: "error",
        replaceKey: "ci-status",
        ttlMs: 30_000,
      });
      assert.equal((r1.result as { isError?: boolean }).isError, undefined);
      assert.equal(spoke[0]?.priority, "urgent");
      assert.equal(spoke[0]?.condense, "always");
      assert.equal(spoke[0]?.style, "alert");
      assert.equal(spoke[0]?.cue, "error");
      assert.equal(spoke[0]?.replaceKey, "ci-status");
      assert.equal(spoke[0]?.ttlMs, 30_000);

      // voice_reply with segments only (no text)
      const r2 = await callTool(11, "voice_reply", {
        segments: [
          { text: "Part one.", voice: "alba", pauseMs: 200, cue: "info" },
          { text: "Part two.", voice: "marius" },
        ],
        priority: "ambient",
      });
      assert.equal((r2.result as { isError?: boolean }).isError, undefined);
      assert.equal(spoke[1]?.text, "");
      assert.equal(spoke[1]?.priority, "ambient");
      assert.equal(spoke[1]?.segments?.length, 2);
      assert.equal(spoke[1]?.segments?.[0]?.cue, "info");

      // voice_cue
      const r3 = await callTool(12, "voice_cue", { cue: "done", forcePlay: true });
      assert.equal((r3.result as { isError?: boolean }).isError, undefined);
      assert.deepEqual(cues, [{ cue: "done", blockId: "pane-7", cwd: "/tmp/project", forcePlay: true }]);

      // voice_cue invalid
      const r3Err = await callTool(13, "voice_cue", { cue: "bogus" });
      assert.equal((r3Err.result as { isError?: boolean }).isError, true);

      // voice_briefing
      const r4 = await callTool(14, "voice_briefing", {
        agent: "claude",
        project: "rex-voice",
        limit: 5,
        markHeard: false,
        voice: "alba",
        autoplay: false,
        forceSpeak: true,
      });
      assert.equal((r4.result as { isError?: boolean }).isError, undefined);
      assert.deepEqual(briefings, [
        {
          agent: "claude",
          project: "rex-voice",
          limit: 5,
          markHeard: false,
          voice: "alba",
          autoplay: false,
          forceSpeak: true,
        },
      ]);

      // voice_ask
      const r5 = await callTool(15, "voice_ask", {
        question: "Ship release v2?",
        choices: ["Ship", "Hold"],
        timeoutMs: 45_000,
        wait: true,
        agent: "codex",
        voice: "marius",
        forceSpeak: true,
      });
      assert.equal((r5.result as { isError?: boolean }).isError, undefined);
      assert.equal(asks.length, 1);
      assert.deepEqual(asks[0], {
        question: "Ship release v2?",
        choices: ["Ship", "Hold"],
        timeoutMs: 45_000,
        wait: true,
        agent: "codex",
        voice: "marius",
        forceSpeak: true,
        sessionId: "sess-42",
        blockId: "pane-7",
        cwd: "/tmp/project",
      });
      const askPayload = JSON.parse(
        (r5.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as AskResponse;
      assert.equal(askPayload.prompt.status, "answered");
      assert.equal(askPayload.prompt.answer, "Ship");

      // voice_read
      const r6 = await callTool(16, "voice_read", {
        filePath: "/tmp/notes.md",
        title: "Design Notes",
        mode: "summary",
        voice: "fantine",
        autoplay: true,
        forceSpeak: false,
        priority: "ambient",
      });
      assert.equal((r6.result as { isError?: boolean }).isError, undefined);
      assert.deepEqual(reads, [
        {
          text: undefined,
          filePath: "/tmp/notes.md",
          title: "Design Notes",
          mode: "summary",
          voice: "fantine",
          segments: undefined,
          autoplay: true,
          forceSpeak: false,
          priority: "ambient",
          sessionId: "sess-42",
          blockId: "pane-7",
          cwd: "/tmp/project",
        },
      ]);

      // voice_read missing input
      const r6Err = await callTool(17, "voice_read", { title: "Empty" });
      assert.equal((r6Err.result as { isError?: boolean }).isError, true);

      // voice_control presence
      const r7 = await callTool(18, "voice_control", { action: "presence" });
      const presencePayload = JSON.parse(
        (r7.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as PresenceSnapshot & { ok: boolean };
      assert.equal(presencePayload.ok, true);
      assert.equal(presencePayload.activeRoute, "local");

      // voice_control prompts
      const r8 = await callTool(19, "voice_control", {
        action: "prompts",
        status: "pending",
        limit: 10,
      });
      const promptsPayload = JSON.parse(
        (r8.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { prompts: PromptRecord[] };
      assert.equal(promptsPayload.prompts.length, 1);
      assert.deepEqual(promptFilters, [{ status: "pending", limit: 10 }]);

      // voice_control respond
      const r9 = await callTool(20, "voice_control", {
        action: "respond",
        promptId: "prompt-1",
        answer: "Yes",
      });
      assert.equal((r9.result as { isError?: boolean }).isError, undefined);
      assert.deepEqual(promptResponses, [{ id: "prompt-1", answer: "Yes", answeredBy: "mcp" }]);
    } finally {
      server.stop();
      input.end();
      output.end();
    }
  });
});
