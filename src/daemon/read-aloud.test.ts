import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { normalizeSpeechSegments, prepareReadAloudChunks } from "./read-aloud.js";

describe("prepareReadAloudChunks", () => {
  it("cleans and chunks a long markdown document without truncating at 420 chars", async () => {
    const doc = `
# Release Notes

We shipped a major update to [the voice daemon](https://example.com/docs/daemon) in \`/Users/alice/projects/rex-voice/src/daemon/server.ts\`.
The new pipeline improves latency and reliability across every supported audio sink.

| Endpoint | Method |
| --- | --- |
| /briefing | POST |
| /feed.xml | GET |

---

## Key Improvements

- Added catchup briefings grouped by project and agent
- Added multi-chunk read-aloud synthesis for long documents
- Added an RSS podcast feed for unheard clips

Here is an example configuration:

\`\`\`json
{
  "port": 47821,
  "mode": "auto"
}
\`\`\`

Finally, make sure you restart the background daemon after upgrading. Every existing endpoint remains fully backward compatible with prior CLI versions and hooks.
`;

    const chunks = await prepareReadAloudChunks(doc, {
      mode: "full",
      maxChunkChars: 200,
    });

    assert.ok(chunks.length >= 3, `expected multiple chunks, got ${chunks.length}`);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 200, `chunk exceeded maxChunkChars: ${chunk.length}`);
    }

    const joined = chunks.join(" ");
    assert.ok(joined.length > 420, "full mode must not truncate to 420 chars");
    assert.ok(joined.includes("Release Notes."));
    assert.ok(joined.includes("the voice daemon"));
    assert.ok(joined.includes("server.ts"));
    assert.ok(!joined.includes("/Users/alice"));
    assert.ok(!joined.includes("https://"));
    assert.ok(!joined.includes("| Endpoint"));
    assert.ok(!joined.includes("47821"));
    assert.ok(joined.includes("Code block omitted."));
    assert.ok(joined.includes("Key Improvements."));
    assert.ok(joined.includes("backward compatible"));
  });

  it("splits cleanly at sentence boundaries without cutting mid-sentence", async () => {
    const text = [
      "First sentence talks about engine.ts and its queue.",
      "Second sentence explains how the audio worker starts up quickly.",
      "Third sentence confirms that playback resumes smoothly after a pause.",
      "Fourth sentence wraps up the verification checklist cleanly.",
    ].join(" ");

    const chunks = await prepareReadAloudChunks(text, { maxChunkChars: 130 });
    assert.ok(chunks.length >= 2);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= 130);
      assert.ok(/[.!?]$/.test(chunk), `expected chunk to end on sentence boundary: "${chunk}"`);
    }
    assert.equal(chunks.join(" "), text);
  });

  it("prepends title cleanly when missing and avoids duplicating an existing heading", async () => {
    const chunks = await prepareReadAloudChunks("Body text explaining the design.", {
      title: "Architecture Overview",
    });
    assert.deepEqual(chunks, ["Architecture Overview. Body text explaining the design."]);

    const deduped = await prepareReadAloudChunks(
      "# Architecture Overview\n\nBody text explaining the design.",
      { title: "Architecture Overview" },
    );
    assert.deepEqual(deduped, ["Architecture Overview. Body text explaining the design."]);
  });

  it("handles code-only and empty inputs gracefully", async () => {
    assert.deepEqual(await prepareReadAloudChunks("   \n  "), []);

    const codeOnly = await prepareReadAloudChunks("```ts\nconst a = 1;\n```\n\n```ts\nconst b = 2;\n```");
    assert.deepEqual(codeOnly, ["Code block omitted."]);
  });

  it("supports summary mode with mocked LLM and deterministic fallback", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "First summary sentence. Second summary sentence with more context.",
              },
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const llmChunks = await prepareReadAloudChunks(
        "Long report text. ".repeat(40),
        {
          mode: "summary",
          maxChunkChars: 55,
          title: "Daily Digest",
          summarizeConfig: {
            url: `http://127.0.0.1:${port}/v1`,
            model: "qwen3-4b",
          },
        },
      );
      assert.ok(llmChunks.length >= 2);
      assert.ok(llmChunks[0]?.startsWith("Daily Digest."));
      assert.equal(
        llmChunks.join(" "),
        "Daily Digest. First summary sentence. Second summary sentence with more context.",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Deterministic summary mode without LLM
    const detChunks = await prepareReadAloudChunks(
      "Sentence one explains the build. ".repeat(40),
      { mode: "summary", maxChunkChars: 300 },
    );
    assert.ok(detChunks.length >= 1);
    assert.ok(detChunks.join(" ").length <= 900);
  });
});

describe("normalizeSpeechSegments", () => {
  it("trims text, filters empty segments, and clamps pauseMs to [0, 5000]", () => {
    const normalized = normalizeSpeechSegments([
      { text: "  Hello world.  ", voice: "  alba ", pauseMs: -250, cue: "info" },
      { text: "   ", voice: "marius", pauseMs: 400 },
      { text: "Second line", pauseMs: 12_000 },
      { text: "Third line", pauseMs: 350.6, voice: "   " },
      { text: "Fourth line", pauseMs: Number.NaN },
    ]);

    assert.deepEqual(normalized, [
      { text: "Hello world.", voice: "alba", pauseMs: 0, cue: "info" },
      { text: "Second line", pauseMs: 5000 },
      { text: "Third line", pauseMs: 351 },
      { text: "Fourth line" },
    ]);
  });
});
