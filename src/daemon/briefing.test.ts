import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import type { ClipRecord } from "../types.js";
import { BRIEFING_SYSTEM_PROMPT, generateBriefingText } from "./briefing.js";

function makeClip(overrides: Partial<ClipRecord> & { id: string; text: string }): ClipRecord {
  return {
    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    agent: "claude",
    host: "localhost",
    mimeType: "audio/wav",
    status: "unheard",
    ...overrides,
  };
}

describe("generateBriefingText", () => {
  it("returns empty string for an empty clip list", async () => {
    assert.equal(await generateBriefingText([]), "");
  });

  it("produces a deterministic multi-project grouped catchup summary", async () => {
    const clips: ClipRecord[] = [
      makeClip({
        id: "c1",
        agent: "claude",
        cwd: "/Users/dev/projects/rex-voice",
        text: "Added podcast feed rendering.",
      }),
      makeClip({
        id: "c2",
        agent: "codex",
        cwd: "/Users/dev/projects/api",
        text: "Fixed the auth token refresh bug",
      }),
      makeClip({
        id: "c3",
        agent: "claude",
        cwd: "/Users/dev/projects/rex-voice/",
        text: "Read aloud chunking tests are passing.",
      }),
    ];

    const summary = await generateBriefingText(clips);
    assert.ok(summary.startsWith("Catchup across 3 updates."));
    assert.ok(summary.includes("In rex-voice, claude: Added podcast feed rendering. Read aloud chunking tests are passing."));
    assert.ok(summary.includes("In api, codex: Fixed the auth token refresh bug."));
    assert.ok(summary.length <= 900);
  });

  it("calls mocked HTTP LLM with briefing prompt and falls back cleanly on HTTP error", async () => {
    const receivedBodies: Array<{
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    }> = [];
    let statusCode = 200;
    const llmReply =
      "In rex-voice, Claude added the podcast feed and verified read-aloud tests. Over in api, Codex fixed token refresh.";

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          // ignore
        }
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        if (statusCode !== 200) {
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: `<think>draft</think> ${llmReply}` } }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const clips: ClipRecord[] = [
      makeClip({
        id: "c1",
        agent: "claude",
        cwd: "/Users/dev/projects/rex-voice",
        text: "Added podcast feed rendering.",
      }),
      makeClip({
        id: "c2",
        agent: "codex",
        cwd: "/Users/dev/projects/api",
        text: "Fixed token refresh.",
      }),
    ];

    try {
      const synthesized = await generateBriefingText(clips, {
        url: baseUrl,
        model: "qwen3-4b",
      });
      assert.equal(synthesized, llmReply);
      assert.equal(receivedBodies.length, 1);
      assert.equal(receivedBodies[0]?.model, "qwen3-4b");
      assert.equal(receivedBodies[0]?.messages?.[0]?.content, BRIEFING_SYSTEM_PROMPT);
      const userPrompt = receivedBodies[0]?.messages?.[1]?.content ?? "";
      assert.ok(userPrompt.includes("Project: rex-voice"));
      assert.ok(userPrompt.includes("Project: api"));

      // Fallback on HTTP error
      statusCode = 500;
      const fallback = await generateBriefingText(clips, {
        url: baseUrl,
        model: "qwen3-4b",
      });
      assert.ok(fallback.startsWith("Catchup across 2 updates."));
      assert.ok(fallback.includes("In rex-voice, claude: Added podcast feed rendering."));
      assert.ok(fallback.includes("In api, codex: Fixed token refresh."));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
