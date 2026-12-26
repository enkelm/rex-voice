import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defaultConfig } from "../config.js";
import type { SynthesizeOptions, SynthesizeResult, TtsAdapter, TtsWorkerStatus } from "../types.js";
import { HttpTtsAdapter } from "./http.js";
import { TtsManager } from "./manager.js";
import { PocketTtsAdapter } from "./pocket-tts.js";
import { SayTtsAdapter } from "./say.js";

function createTestWav(durationMs = 400, overrideDataSize?: number): Buffer {
  const sampleRate = 24_000;
  const numSamples = Math.round((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE((overrideDataSize ?? dataSize) + 36, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(overrideDataSize ?? dataSize, 40);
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

test("SayTtsAdapter synthesizes valid WAV and falls back gracefully on non-macOS voice names", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS say is only available on Darwin");
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), "rex-voice-say-test-"));
  try {
    const cfg = defaultConfig(dir).tts;
    const adapter = new SayTtsAdapter(cfg);
    assert.equal(await adapter.isAvailable(), true);

    const outPath = join(dir, "hello.wav");
    // Pass a Pocket TTS voice name ("alba") to ensure SayTtsAdapter doesn't fail on fallback.
    const res = await adapter.synthesize("Tests passed.", {
      voice: "alba",
      outputPath: outPath,
    });

    assert.equal(res.backend, "say");
    assert.equal(res.mimeType, "audio/wav");
    assert.equal(res.audioPath, outPath);
    assert.ok(res.durationMs > 100, `Expected durationMs > 100, got ${res.durationMs}`);

    const info = await stat(outPath);
    assert.ok(info.size > 44);
    assert.equal(adapter.status().warm, false);
    assert.equal(adapter.status().rssBytes, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HttpTtsAdapter calls OpenAI-compatible /v1/audio/speech endpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-http-tts-test-"));
  let receivedUrl = "";
  let receivedAuth = "";
  let receivedBody: Record<string, unknown> = {};

  const server = createServer((req, res) => {
    receivedUrl = req.url ?? "";
    receivedAuth = String(req.headers.authorization ?? "");
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(createTestWav(600));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const cfg = {
      ...defaultConfig(dir).tts,
      httpUrl: `http://127.0.0.1:${port}`,
      httpApiKey: "secret-key-123",
      httpModel: "kokoro-v1",
    };
    const adapter = new HttpTtsAdapter(cfg);
    assert.equal(await adapter.isAvailable(), true);

    const outPath = join(dir, "http-out.wav");
    const result = await adapter.synthesize("Build complete.", {
      voice: "af_heart",
      outputPath: outPath,
    });

    assert.equal(receivedUrl, "/v1/audio/speech");
    assert.equal(receivedAuth, "Bearer secret-key-123");
    assert.deepEqual(receivedBody, {
      model: "kokoro-v1",
      input: "Build complete.",
      voice: "af_heart",
      response_format: "wav",
    });
    assert.equal(result.backend, "http");
    assert.equal(result.mimeType, "audio/wav");
    assert.equal(result.durationMs, 600);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("PocketTtsAdapter lazily starts real subprocess, stays warm, and auto-unloads to 0 MB RAM after idle timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-pocket-lifecycle-"));
  const port = await getFreePort();

  // Lightweight real Node HTTP server mimicking pocket-tts `serve` (/health + multipart /tts).
  const mockServerPath = join(dir, "mock-pocket-tts.mjs");
  const mockServerSource = `
import { createServer } from "node:http";

const port = Number(process.argv[2]);
const sampleRate = 24000;
const durationMs = 350;
const dataSize = Math.round((sampleRate * durationMs) / 1000) * 2;
const wav = Buffer.alloc(44 + dataSize);
wav.write("RIFF", 0, "ascii");
// Mimic Pocket TTS StreamingWAVWriter bogus 2_000_000_000 data size!
wav.writeUInt32LE(2000000036, 4);
wav.write("WAVE", 8, "ascii");
wav.write("fmt ", 12, "ascii");
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(sampleRate, 24);
wav.writeUInt32LE(sampleRate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36, "ascii");
wav.writeUInt32LE(2000000000, 40);

const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "healthy" }));
    return;
  }
  if (req.method === "POST" && req.url === "/tts") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      if (body.includes("invalid_voice_xyz")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "voice_url must start with http://" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(wav);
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
    ...defaultConfig(dir).tts,
    pocketTtsPort: port,
    idleTimeoutMs: 450,
  };

  const adapter = new PocketTtsAdapter(cfg, {
    spawnCommand: process.execPath,
    spawnArgs: [mockServerPath, "{port}"],
    startupTimeoutMs: 5_000,
    healthPollIntervalMs: 50,
    shutdownGraceMs: 500,
  });

  try {
    // Initially cold: 0 MB RAM, no PID.
    const cold = adapter.status();
    assert.equal(cold.warm, false);
    assert.equal(cold.pid, undefined);
    assert.equal(cold.rssBytes, 0);

    // First synthesize triggers lazy startup and repairs streamed WAV header.
    const out1 = join(dir, "clip1.wav");
    const r1 = await adapter.synthesize("First clip.", { voice: "alba", outputPath: out1 });
    assert.equal(r1.backend, "pocket-tts");
    assert.equal(r1.durationMs, 350);

    const warm1 = adapter.status();
    assert.equal(warm1.warm, true);
    assert.ok(typeof warm1.pid === "number" && warm1.pid > 0, "Expected live PID when warm");
    assert.ok((warm1.rssBytes ?? 0) > 0, `Expected rssBytes > 0, got ${warm1.rssBytes}`);
    assert.equal(isPidAlive(warm1.pid), true);

    const firstPid = warm1.pid;

    // Second synthesize (with invalid voice to also verify 400 retry!) reuses the exact same PID.
    const out2 = join(dir, "clip2.wav");
    const r2 = await adapter.synthesize("Second clip.", {
      voice: "invalid_voice_xyz",
      outputPath: out2,
    });
    assert.equal(r2.durationMs, 350);
    assert.equal(adapter.status().pid, firstPid, "Expected warm subprocess PID to be reused");

    // Wait past idleTimeoutMs so automatic unload fires.
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (adapter.status().warm || isPidAlive(firstPid))) {
      await new Promise((r) => setTimeout(r, 75));
    }

    const afterIdle = adapter.status();
    assert.equal(afterIdle.warm, false, "Expected warm === false after idle unload");
    assert.equal(afterIdle.pid, undefined, "Expected pid === undefined after idle unload");
    assert.equal(afterIdle.rssBytes, 0, "Expected rssBytes === 0 after idle unload");
    assert.equal(isPidAlive(firstPid), false, `Expected PID ${firstPid} to be dead after idle unload`);
  } finally {
    await adapter.unload();
    await rm(dir, { recursive: true, force: true });
  }
});

test("TtsManager selects best backend in auto mode and falls back to say on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-manager-test-"));
  let unloaded: string[] = [];

  const makeMockAdapter = (
    name: TtsAdapter["name"],
    opts: { available: boolean; fail?: boolean },
  ): TtsAdapter => ({
    name,
    async isAvailable() {
      return opts.available;
    },
    async synthesize(_text: string, synthOpts: SynthesizeOptions): Promise<SynthesizeResult> {
      if (opts.fail) {
        throw new Error(`${name} boom`);
      }
      return {
        audioPath: synthOpts.outputPath,
        durationMs: 250,
        mimeType: "audio/wav",
        backend: name,
      };
    },
    status(): TtsWorkerStatus {
      return { backend: name, warm: false, rssBytes: 0, idleTimeoutMs: 0 };
    },
    async unload() {
      unloaded.push(name);
    },
  });

  try {
    const cfg = { ...defaultConfig(dir).tts, backend: "auto" as const };
    const manager = new TtsManager(cfg, {
      pocketTts: makeMockAdapter("pocket-tts", { available: true, fail: true }),
      http: makeMockAdapter("http", { available: false }),
      say: makeMockAdapter("say", { available: true }),
    });

    const result = await manager.synthesize("Fallback works.", {
      outputPath: join(dir, "out.wav"),
    });
    assert.equal(result.backend, "say");
    assert.equal(manager.activeAdapter().name, "say");
    assert.equal(manager.name, "say");

    await manager.unload();
    assert.deepEqual(unloaded.sort(), ["http", "pocket-tts", "say"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
