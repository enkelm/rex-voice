import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultConfig } from "../config.js";
import type {
  SttAdapter,
  SttWorkerStatus,
  TranscribeOptions,
  TranscribeResult,
} from "../types.js";
import { HttpSttAdapter, resolveTranscriptionEndpoint } from "./http.js";
import { LocalWhisperSttAdapter } from "./local-whisper.js";
import { SttManager } from "./manager.js";

function sampleAudioBuffer(): Buffer {
  // Minimal valid-looking RIFF WAV header + short silent PCM payload.
  const buf = Buffer.alloc(44 + 320);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + 320, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(320, 40);
  return buf;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

test("resolveTranscriptionEndpoint normalizes base, /v1, and full /transcriptions URLs", () => {
  assert.equal(
    resolveTranscriptionEndpoint("http://127.0.0.1:8080"),
    "http://127.0.0.1:8080/v1/audio/transcriptions",
  );
  assert.equal(
    resolveTranscriptionEndpoint("http://127.0.0.1:8080/v1/"),
    "http://127.0.0.1:8080/v1/audio/transcriptions",
  );
  assert.equal(
    resolveTranscriptionEndpoint("https://api.example.com/custom/transcriptions/"),
    "https://api.example.com/custom/transcriptions",
  );
});

test("HttpSttAdapter posts multipart audio to OpenAI-compatible endpoint and parses JSON or text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-http-stt-test-"));
  let receivedUrl = "";
  let receivedAuth = "";
  let receivedContentType = "";
  let receivedBody = "";
  let mode: "json" | "text" = "json";

  const server = createServer((req, res) => {
    receivedUrl = req.url ?? "";
    receivedAuth = String(req.headers.authorization ?? "");
    receivedContentType = String(req.headers["content-type"] ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedBody = Buffer.concat(chunks).toString("utf8");
      if (mode === "json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            text: "  Deploy looks good, proceed.  ",
            language: "en",
            duration: 2.35,
          }),
        );
      } else {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("Plain text transcript\n");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const unconfigured = new HttpSttAdapter({ ...defaultConfig(dir).stt, httpUrl: undefined });
    assert.equal(await unconfigured.isAvailable(), false);

    const cfg = {
      ...defaultConfig(dir).stt,
      httpUrl: `http://127.0.0.1:${port}`,
      httpApiKey: "stt-secret-key",
      httpModel: "whisper-large-v3",
      language: "en",
    };
    const adapter = new HttpSttAdapter(cfg);
    assert.equal(await adapter.isAvailable(), true);

    const jsonResult = await adapter.transcribe(sampleAudioBuffer(), {
      mimeType: "audio/wav",
      filename: "reply.wav",
      prompt: "Rex voice approval",
    });

    assert.equal(receivedUrl, "/v1/audio/transcriptions");
    assert.equal(receivedAuth, "Bearer stt-secret-key");
    assert.ok(receivedContentType.includes("multipart/form-data"));
    assert.ok(receivedBody.includes('name="model"'));
    assert.ok(receivedBody.includes("whisper-large-v3"));
    assert.ok(receivedBody.includes('name="language"'));
    assert.ok(receivedBody.includes('name="prompt"'));
    assert.ok(receivedBody.includes("Rex voice approval"));
    assert.ok(receivedBody.includes('filename="reply.wav"'));

    assert.equal(jsonResult.backend, "http");
    assert.equal(jsonResult.text, "Deploy looks good, proceed.");
    assert.equal(jsonResult.language, "en");
    assert.equal(jsonResult.durationMs, 2350);
    assert.equal(adapter.status().warm, false);
    assert.equal(adapter.status().rssBytes, 0);
    assert.ok(adapter.status().lastUsedAt);

    mode = "text";
    const textResult = await adapter.transcribe(sampleAudioBuffer());
    assert.equal(textResult.text, "Plain text transcript");
    assert.equal(textResult.backend, "http");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalWhisperSttAdapter lazily spawns server, transcribes, reuses PID, and auto-unloads to 0 MB RAM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-local-stt-server-"));
  const port = await getFreePort();

  const mockServerPath = join(dir, "mock-whisper-server.mjs");
  const mockServerSource = `
import { createServer } from "node:http";

const port = Number(process.argv[2]);
let count = 0;

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.method === "POST" && req.url === "/inference") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      count += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "Transcript #" + count, language: "en", duration: 1.2 }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});

server.listen(port, "127.0.0.1");
`;
  await writeFile(mockServerPath, mockServerSource, "utf8");

  const cfg = {
    ...defaultConfig(dir).stt,
    localPort: port,
    idleTimeoutMs: 450,
  };

  const adapter = new LocalWhisperSttAdapter(cfg, {
    spawnCommand: process.execPath,
    spawnArgs: [mockServerPath, "{port}"],
    startupTimeoutMs: 5_000,
    healthPollIntervalMs: 50,
    shutdownGraceMs: 500,
  });

  try {
    assert.equal(await adapter.isAvailable(), true);

    const cold = adapter.status();
    assert.equal(cold.warm, false);
    assert.equal(cold.pid, undefined);
    assert.equal(cold.rssBytes, 0);

    const r1 = await adapter.transcribe(sampleAudioBuffer(), { language: "en" });
    assert.equal(r1.backend, "local-whisper");
    assert.equal(r1.text, "Transcript #1");
    assert.equal(r1.durationMs, 1200);

    const warm1 = adapter.status();
    assert.equal(warm1.warm, true);
    assert.ok(typeof warm1.pid === "number" && warm1.pid > 0);
    assert.ok((warm1.rssBytes ?? 0) > 0);
    assert.equal(isPidAlive(warm1.pid), true);

    const firstPid = warm1.pid;

    const r2 = await adapter.transcribe(sampleAudioBuffer());
    assert.equal(r2.text, "Transcript #2");
    assert.equal(adapter.status().pid, firstPid, "Expected warm subprocess PID to be reused");

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (adapter.status().warm || isPidAlive(firstPid))) {
      await new Promise((r) => setTimeout(r, 75));
    }

    const afterIdle = adapter.status();
    assert.equal(afterIdle.warm, false);
    assert.equal(afterIdle.pid, undefined);
    assert.equal(afterIdle.rssBytes, 0);
    assert.equal(isPidAlive(firstPid), false);
  } finally {
    await adapter.unload();
    await rm(dir, { recursive: true, force: true });
  }
});

test("LocalWhisperSttAdapter supports one-shot CLI mode with 0 MB idle RAM", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-local-stt-cli-"));
  const cliScriptPath = join(dir, "mock-whisper-cli.mjs");
  const cliSource = `
import { statSync } from "node:fs";
const filePath = process.argv[2];
const size = statSync(filePath).size;
process.stdout.write(JSON.stringify({ text: "CLI heard " + size + " bytes", language: "en" }));
`;
  await writeFile(cliScriptPath, cliSource, "utf8");

  try {
    const cfg = defaultConfig(dir).stt;
    const adapter = new LocalWhisperSttAdapter(cfg, {
      cliCommand: process.execPath,
      cliArgs: [cliScriptPath, "{file}"],
    });

    assert.equal(await adapter.isAvailable(), true);
    const audio = sampleAudioBuffer();
    const res = await adapter.transcribe(audio, { filename: "clip.wav" });
    assert.equal(res.backend, "local-whisper");
    assert.equal(res.text, `CLI heard ${audio.length} bytes`);
    assert.equal(res.language, "en");

    // One-shot CLI leaves 0 MB idle RAM.
    const status = adapter.status();
    assert.equal(status.warm, false);
    assert.equal(status.pid, undefined);
    assert.equal(status.rssBytes, 0);
    assert.ok(status.lastUsedAt);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SttManager falls back across local-whisper and http according to configured backend", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-stt-manager-"));
  const unloaded: string[] = [];

  const makeMockAdapter = (
    name: SttAdapter["name"],
    opts: { available: boolean; fail?: boolean; warm?: boolean },
  ): SttAdapter => ({
    name,
    async isAvailable() {
      return opts.available;
    },
    async transcribe(_audio: Buffer, _tOpts?: TranscribeOptions): Promise<TranscribeResult> {
      if (opts.fail) {
        throw new Error(`${name} boom`);
      }
      return {
        text: `transcribed by ${name}`,
        backend: name,
      };
    },
    status(): SttWorkerStatus {
      return {
        backend: name,
        warm: Boolean(opts.warm),
        rssBytes: opts.warm ? 1024 : 0,
        idleTimeoutMs: 0,
      };
    },
    async unload() {
      unloaded.push(name);
    },
  });

  try {
    // auto mode: local-whisper fails -> falls back to http
    const autoManager = new SttManager(
      { ...defaultConfig(dir).stt, backend: "auto" },
      {
        localWhisper: makeMockAdapter("local-whisper", { available: true, fail: true }),
        http: makeMockAdapter("http", { available: true }),
      },
    );

    const autoRes = await autoManager.transcribe(sampleAudioBuffer());
    assert.equal(autoRes.backend, "http");
    assert.equal(autoRes.text, "transcribed by http");
    assert.equal(autoManager.name, "http");
    assert.equal(autoManager.activeAdapter().name, "http");

    // http mode: http unavailable -> falls back to local-whisper
    const httpManager = new SttManager(
      { ...defaultConfig(dir).stt, backend: "http" },
      {
        http: makeMockAdapter("http", { available: false }),
        localWhisper: makeMockAdapter("local-whisper", { available: true, warm: true }),
      },
    );

    const httpFallback = await httpManager.transcribe(sampleAudioBuffer());
    assert.equal(httpFallback.backend, "local-whisper");
    assert.equal(httpManager.status().warm, true);

    await autoManager.unload();
    assert.deepEqual(unloaded.sort(), ["http", "local-whisper"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
