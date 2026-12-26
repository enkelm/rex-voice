import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type {
  ClipRecord,
  DaemonHealth,
  SpeakRequest,
  SpeakResponse,
  VoiceMode,
} from "../types.js";
import { VoiceMcpServer, type McpDaemonClient } from "./server.js";

function createFakeDaemon(): {
  daemon: McpDaemonClient;
  spoke: SpeakRequest[];
  modeChanges: Array<{ mode: VoiceMode; blockId?: string }>;
} {
  const spoke: SpeakRequest[] = [];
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
    async speak(req: SpeakRequest): Promise<SpeakResponse> {
      spoke.push(req);
      const clip: ClipRecord = {
        id: `clip-${clips.length + 1}`,
        createdAt: new Date().toISOString(),
        agent: req.agent ?? "agent",
        host: "test",
        text: req.text,
        mimeType: "audio/wav",
        status: "queued",
        source: req.source,
      };
      clips.unshift(clip);
      return { clip, audioUrl: `http://127.0.0.1:47821/clips/${clip.id}/audio` };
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

  return { daemon, spoke, modeChanges };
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
        ["voice_reply", "voice_control"],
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
});
