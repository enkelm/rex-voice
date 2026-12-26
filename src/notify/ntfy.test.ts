import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { ClipRecord, NtfyConfig } from "../types.js";
import { formatNtfyTitle, NtfyNotifier } from "./ntfy.js";

function sampleClip(overrides: Partial<ClipRecord> = {}): ClipRecord {
  return {
    id: "clip-abc-123",
    createdAt: "2026-12-26T13:30:00Z",
    agent: "claude",
    sessionId: "session:01a27abc-627a-785e-96d4-acf668054eda",
    cwd: "/Users/alice/projects/rex-voice",
    host: "odin-mac",
    text: "Build passed. All 24 tests are green.",
    mimeType: "audio/wav",
    status: "played",
    ...overrides,
  };
}

test("formatNtfyTitle combines agent and project basename", () => {
  assert.equal(formatNtfyTitle(sampleClip()), "claude - rex-voice");
  assert.equal(formatNtfyTitle(sampleClip({ cwd: undefined })), "claude");
  assert.equal(formatNtfyTitle(sampleClip({ agent: "codex", cwd: "/tmp/demo/" })), "codex - demo");
});

test("NtfyNotifier posts exact headers, Bearer auth, Click URL, and UTF-8 body", async () => {
  let reqMethod = "";
  let reqPath = "";
  let reqHeaders: IncomingHttpHeaders = {};
  let reqBody = "";

  const server = createServer((req, res) => {
    reqMethod = req.method ?? "";
    reqPath = req.url ?? "";
    reqHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      reqBody = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "ok" }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const cfg: NtfyConfig = {
      enabled: true,
      serverUrl: `http://127.0.0.1:${port}/`,
      topic: "rex-alerts-private",
      token: "tk_super_secret_token",
      priority: "high",
      clipBaseUrl: "https://mac.tailnet.ts.net:47821",
    };

    const notifier = new NtfyNotifier(cfg);
    assert.equal(notifier.isConfigured(), true);

    const clip = sampleClip({ text: "Deploy complete — ready for review 🚀" });
    const res = await notifier.notify(clip, {
      clickUrl: "rex://session/01a27abc-627a-785e-96d4-acf668054eda",
    });

    assert.deepEqual(res, { sent: true, statusCode: 200 });
    assert.equal(reqMethod, "POST");
    assert.equal(reqPath, "/rex-alerts-private");
    assert.equal(reqHeaders.title, "claude - rex-voice");
    assert.equal(reqHeaders.priority, "high");
    assert.equal(reqHeaders.tags, "loud_sound");
    assert.equal(reqHeaders.click, "rex://session/01a27abc-627a-785e-96d4-acf668054eda");
    assert.equal(reqHeaders.authorization, "Bearer tk_super_secret_token");
    assert.equal(reqBody, "Deploy complete — ready for review 🚀");

    // Verify fallback Click URL uses clipBaseUrl when opts.clickUrl is omitted.
    const res2 = await notifier.notify(clip);
    assert.equal(res2.sent, true);
    assert.equal(
      reqHeaders.click,
      "https://mac.tailnet.ts.net:47821/clips/clip-abc-123",
    );
  } finally {
    server.close();
  }
});

test("NtfyNotifier handles unconfigured state, HTTP errors, and network failures without throwing", async () => {
  const unconfigured = new NtfyNotifier({
    enabled: false,
    serverUrl: "https://ntfy.sh",
    priority: "high",
  });
  assert.equal(unconfigured.isConfigured(), false);
  const resUnconf = await unconfigured.notify(sampleClip());
  assert.equal(resUnconf.sent, false);
  assert.ok(resUnconf.error);

  // HTTP 403 server
  const errServer = createServer((_req, res) => {
    res.writeHead(403, "Forbidden");
    res.end("forbidden");
  });
  await new Promise<void>((resolve) => errServer.listen(0, "127.0.0.1", resolve));
  const errPort = (errServer.address() as AddressInfo).port;

  try {
    const notifier403 = new NtfyNotifier({
      enabled: true,
      serverUrl: `http://127.0.0.1:${errPort}`,
      topic: "locked",
      token: "tk_must_never_leak",
      priority: "high",
    });
    const res403 = await notifier403.notify(sampleClip());
    assert.equal(res403.sent, false);
    assert.equal(res403.statusCode, 403);
    assert.ok(res403.error && !res403.error.includes("tk_must_never_leak"));
  } finally {
    errServer.close();
  }

  // Network error on closed port
  const closedPort = await new Promise<number>((resolve) => {
    const tmp = createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const p = (tmp.address() as AddressInfo).port;
      tmp.close(() => resolve(p));
    });
  });

  const notifierNetErr = new NtfyNotifier(
    {
      enabled: true,
      serverUrl: `http://127.0.0.1:${closedPort}`,
      topic: "unreachable",
      token: "tk_secret_net",
      priority: "high",
    },
    { timeoutMs: 1000 },
  );
  const resNet = await notifierNetErr.notify(sampleClip());
  assert.equal(resNet.sent, false);
  assert.ok(resNet.error && !resNet.error.includes("tk_secret_net"));
});
