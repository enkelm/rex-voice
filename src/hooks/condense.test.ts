import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig } from "../config.js";
import type { SpeakRequest, SpeakResponse } from "../types.js";
import {
  callSummarizerLlm,
  cleanLlmVoiceOutput,
  condenseForSpeech,
  condenseForSpeechDeterministic,
  DEFAULT_ALERT_PROMPT,
  DEFAULT_BRIEF_PROMPT,
  DEFAULT_VOICE_MEMO_PROMPT,
  needsVoiceRewrite,
  resolveChatCompletionsUrl,
} from "./condense.js";
import { isWorkerPaneEnv, parseStopHookInput, runStopHook } from "./stop-hook.js";

describe("condenseForSpeech", () => {
  it("extracts <spoken> block verbatim when present", async () => {
    const raw = `
## Detailed Report
\`\`\`ts
const x = 1;
\`\`\`
<spoken>All four tests passed and the daemon is ready.</spoken>
More markdown details here.
`;
    assert.equal(
      condenseForSpeechDeterministic(raw),
      "All four tests passed and the daemon is ready.",
    );
    assert.equal(
      await condenseForSpeech(raw, { command: "exit 1" }),
      "All four tests passed and the daemon is ready.",
    );
  });

  it("strips code blocks, markdown formatting, tables, HTML, URLs, and collapses paths", () => {
    const raw = `
## Summary

Updated **/Users/alice/projects/rex-voice/src/daemon/engine.ts** and \`~/Projects/app/config.ts:42\` to fix \`queue_state\`.

| File | Status |
| --- | --- |
| engine.ts | Done |

---

See https://example.com/docs/details for <b>more</b> info or [the changelog](https://example.com/changes).

\`\`\`typescript
export function hiddenCode() {
  return "should not be read aloud";
}
\`\`\`

- Added FIFO playback
- Verified all unit tests pass
`;
    const result = condenseForSpeechDeterministic(raw, 420);
    assert.ok(!result.includes("```"), "should strip code fences");
    assert.ok(!result.includes("hiddenCode"), "should strip fenced code content");
    assert.ok(!result.includes("/Users/alice"), "should collapse POSIX absolute path");
    assert.ok(!result.includes("~/Projects"), "should collapse tilde path");
    assert.ok(result.includes("engine.ts"), "should keep basename engine.ts");
    assert.ok(result.includes("config.ts"), "should keep basename config.ts");
    assert.ok(result.includes("queue_state"), "should preserve snake_case identifier");
    assert.ok(!result.includes("https://"), "should strip raw URLs");
    assert.ok(!result.includes("<b>"), "should strip HTML tags");
    assert.ok(!result.includes("| File"), "should strip markdown tables");
    assert.ok(!result.includes("**"), "should strip bold markers");
    assert.ok(!result.includes("`"), "should strip inline backticks");
    assert.ok(result.includes("the changelog"), "should keep markdown link label");
    assert.ok(result.includes("Added FIFO playback"), "should keep list prose");
  });

  it("trims cleanly at sentence boundaries to maxSpokenChars", () => {
    const raw =
      "First sentence explains the build succeeded. Second sentence notes that all forty tests passed cleanly. Third sentence has lots of extra detail that exceeds the spoken character budget by quite a margin.";
    const trimmed = condenseForSpeechDeterministic(raw, 115);
    assert.equal(
      trimmed,
      "First sentence explains the build succeeded. Second sentence notes that all forty tests passed cleanly.",
    );
    assert.ok(trimmed.length <= 115);
  });

  it("uses optional external summarizer when long and falls back cleanly on error", async () => {
    const longReply = "This is a long coding agent reply. ".repeat(20);

    const summarized = await condenseForSpeech(longReply, {
      maxDirectChars: 50,
      maxSpokenChars: 200,
      command: `node -e "process.stdin.resume(); process.stdin.on('end', () => console.log('External summary worked.'))"`,
    });
    assert.equal(summarized, "External summary worked.");

    // Non-zero exit falls back cleanly to deterministic condensation.
    const fallback = await condenseForSpeech(longReply, {
      maxDirectChars: 50,
      maxSpokenChars: 120,
      command: `node -e "process.exit(2)"`,
    });
    assert.ok(fallback.startsWith("This is a long coding agent reply."));
    assert.ok(fallback.length <= 120);
  });

  it("detects technical artifacts even in short replies and cleans LLM output", () => {
    assert.equal(needsVoiceRewrite("Done, everything looks good."), false);
    assert.equal(needsVoiceRewrite("Updated engine.ts with a fix."), true);
    assert.equal(needsVoiceRewrite("Triggered clip my6idnt6-72a08fb9 on 127.0.0.1:47821."), true);
    assert.equal(needsVoiceRewrite("Set `mode: on` to speak locally."), true);

    assert.equal(
      resolveChatCompletionsUrl("http://127.0.0.1:8000"),
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    assert.equal(
      resolveChatCompletionsUrl("http://127.0.0.1:8000/v1/"),
      "http://127.0.0.1:8000/v1/chat/completions",
    );
    assert.equal(
      resolveChatCompletionsUrl("http://127.0.0.1:8000/v1/chat/completions"),
      "http://127.0.0.1:8000/v1/chat/completions",
    );

    assert.equal(
      cleanLlmVoiceOutput('<think>let me summarize</think>\n"Here is the summary: The daemon is up and ready."'),
      "The daemon is up and ready.",
    );
  });

  it("calls OpenAI-compatible HTTP summarizer for technical replies and falls back on error", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    let statusCode = 200;
    let replyContent = '<think>internal</think> "The audio routing is working and ready for your reply."';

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
          res.end(JSON.stringify({ error: "boom" }));
          return;
        }
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: replyContent } }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      // Short reply with filename & clip ID should still be rewritten by HTTP LLM.
      const rewritten = await condenseForSpeech(
        "Updated `src/daemon/engine.ts` and tested clip `my6idnt6-72a08fb9`.",
        { url: baseUrl, model: "qwen3-4b", maxDirectChars: 320, maxSpokenChars: 200 },
      );
      assert.equal(rewritten, "The audio routing is working and ready for your reply.");
      assert.equal(receivedBodies.length, 1);
      assert.equal(receivedBodies[0]?.model, "qwen3-4b");

      // Plain short prose skips HTTP LLM completely.
      const skipped = await condenseForSpeech("All set, tests passed.", {
        url: baseUrl,
        model: "qwen3-4b",
        maxDirectChars: 320,
      });
      assert.equal(skipped, "All set, tests passed.");
      assert.equal(receivedBodies.length, 1);

      // HTTP failure falls back cleanly to deterministic condensation.
      statusCode = 503;
      const fallback = await condenseForSpeech("Updated `/Users/me/app/engine.ts` cleanly.", {
        url: baseUrl,
        model: "qwen3-4b",
        maxDirectChars: 320,
      });
      assert.equal(fallback, "Updated engine.ts cleanly.");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports mode never, always, auto and style memo, alert, brief, verbatim", async () => {
    const receivedBodies: Array<{
      model?: string;
      messages?: Array<{ role: string; content: string }>;
    }> = [];
    let replyContent = "Alert: build failed on auth tests.";

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: replyContent } }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const llmConfig = { url: baseUrl, model: "qwen3-4b", maxDirectChars: 320, maxSpokenChars: 420 };

    try {
      // mode: "never" returns rawText.trim() directly and does NOT extract <spoken> or call LLM.
      const rawWithSpoken = "  Updated `src/app.ts`.\n<spoken>Short version.</spoken>  ";
      assert.equal(
        await condenseForSpeech(rawWithSpoken, llmConfig, { mode: "never" }),
        rawWithSpoken.trim(),
      );
      assert.equal(receivedBodies.length, 0);

      // style: "verbatim" still extracts <spoken> when mode !== "never", otherwise returns rawText.trim().
      assert.equal(
        await condenseForSpeech(rawWithSpoken, llmConfig, { mode: "auto", style: "verbatim" }),
        "Short version.",
      );
      const rawMarkdown = "  ## Heading\n`const x = 1;`  ";
      assert.equal(
        await condenseForSpeech(rawMarkdown, llmConfig, { mode: "always", style: "verbatim" }),
        rawMarkdown.trim(),
      );
      assert.equal(receivedBodies.length, 0);

      // mode: "always" invokes LLM even on short plain prose that needsVoiceRewrite() would skip.
      replyContent = "Build failed on auth tests.";
      const alertResult = await condenseForSpeech("All clear for now.", llmConfig, {
        mode: "always",
        style: "alert",
      });
      assert.equal(alertResult, "Build failed on auth tests.");
      assert.equal(receivedBodies.length, 1);
      assert.equal(receivedBodies[0]?.messages?.[0]?.content, DEFAULT_ALERT_PROMPT);

      // style: "brief" uses DEFAULT_BRIEF_PROMPT and allows up to ~600 chars even with default 420 config.
      const longBriefReply = `${"Brief status sentence about the deployment pipeline. ".repeat(10)}Done.`;
      replyContent = longBriefReply;
      const briefResult = await condenseForSpeech("Short note.", llmConfig, {
        mode: "always",
        style: "brief",
      });
      assert.equal(receivedBodies.length, 2);
      assert.equal(receivedBodies[1]?.messages?.[0]?.content, DEFAULT_BRIEF_PROMPT);
      assert.ok(briefResult.length > 420, "brief style should allow >420 chars");
      assert.ok(briefResult.length <= 600, "brief style should cap at <=600 chars");

      // style: "memo" uses DEFAULT_VOICE_MEMO_PROMPT.
      replyContent = "Memo summary.";
      const memoResult = await condenseForSpeech("Plain note.", llmConfig, {
        mode: "always",
        style: "memo",
      });
      assert.equal(memoResult, "Memo summary.");
      assert.equal(receivedBodies[2]?.messages?.[0]?.content, DEFAULT_VOICE_MEMO_PROMPT);

      // Explicit config.prompt overrides style default prompt.
      replyContent = "Custom prompt output.";
      const customResult = await condenseForSpeech(
        "Plain note.",
        { ...llmConfig, prompt: "Custom system prompt." },
        { mode: "always", style: "alert" },
      );
      assert.equal(customResult, "Custom prompt output.");
      assert.equal(receivedBodies[3]?.messages?.[0]?.content, "Custom system prompt.");

      // Deterministic alert mode caps output at <= 180 chars when no LLM is configured.
      const longProse =
        "The continuous integration pipeline failed during integration tests. Three authentication suites timed out waiting for the local database container. You should check the docker daemon and rerun the test job.";
      const detAlert = await condenseForSpeech(longProse, { maxSpokenChars: 420 }, { style: "alert" });
      assert.ok(detAlert.length <= 180);
      assert.ok(detAlert.startsWith("The continuous integration pipeline failed"));

      // callSummarizerLlm can be invoked directly with custom systemPrompt and maxTokens.
      replyContent = "Direct helper reply.";
      const direct = await callSummarizerLlm(llmConfig, "Direct system prompt.", "User content", {
        maxTokens: 120,
      });
      assert.equal(direct, "Direct helper reply.");
      assert.equal(receivedBodies[4]?.messages?.[0]?.content, "Direct system prompt.");
      assert.equal(receivedBodies[4]?.messages?.[1]?.content, "User content");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("stop-hook parsing and execution", () => {
  it("suppresses ephemeral worker panes via env vars while allowing persistent rex-agents sessions", () => {
    assert.equal(isWorkerPaneEnv({}), false);
    assert.equal(isWorkerPaneEnv({ REX_AGENT_WORKER: "1" }), true);
    assert.equal(isWorkerPaneEnv({ REX_AGENTS_WORKER: "true" }), true);
    assert.equal(isWorkerPaneEnv({ REX_WORKER_ID: "w-123" }), true);
    assert.equal(isWorkerPaneEnv({ REX_AGENT_RUN_ID: "run-123", REX_AGENT_LIFECYCLE: "ephemeral" }), true);
    assert.equal(isWorkerPaneEnv({ REX_AGENT_RUN_ID: "run-123" }), true);
    assert.equal(
      isWorkerPaneEnv({ REX_AGENT_RUN_ID: "run-123", REX_AGENT_LIFECYCLE: "persistent" }),
      false,
    );
    assert.equal(isWorkerPaneEnv({ REX_AGENT_WORKER: "0" }), false);
  });

  it("parses claude-stop, agy-stop, codex-stop, pi-stop, and transcript JSONL fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-hook-test-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ role: "user", content: "Run tests" }),
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "thinking", text: "hmm" }, { type: "text", text: "Tests are green." }],
            },
          }),
        ].join("\n"),
      );

      const claude = await parseStopHookInput(
        "claude-stop",
        JSON.stringify({ session_id: "s-1", transcript_path: transcriptPath }),
      );
      assert.equal(claude?.agent, "claude");
      assert.equal(claude?.rawText, "Tests are green.");
      assert.equal(claude?.sessionId, "s-1");

      // agy-stop skips when fullyIdle === false
      const agyNotIdle = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({ fullyIdle: false, lastAssistantMessage: "Still running" }),
      );
      assert.equal(agyNotIdle, null);

      const agyIdle = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({ fullyIdle: true, conversationId: "conv-9", lastAssistantMessage: "All done!" }),
      );
      assert.equal(agyIdle?.agent, "agy");
      assert.equal(agyIdle?.rawText, "All done!");
      assert.equal(agyIdle?.sessionId, "conv-9");

      // agy-stop reads real PLANNER_RESPONSE transcript entries and skips thinking-only steps
      const agyTranscriptPath = join(dir, "agy-transcript.jsonl");
      writeFileSync(
        agyTranscriptPath,
        [
          JSON.stringify({
            step_index: 10,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Build succeeded and all checks pass.",
          }),
          JSON.stringify({
            step_index: 11,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "internal thoughts only",
            tool_calls: [{ name: "run_command" }],
          }),
        ].join("\n"),
      );
      const agyFromTranscript = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({
          fullyIdle: true,
          conversationId: "conv-10",
          transcriptPath: agyTranscriptPath,
        }),
      );
      assert.equal(agyFromTranscript?.agent, "agy");
      assert.equal(agyFromTranscript?.rawText, "Build succeeded and all checks pass.");
      assert.equal(agyFromTranscript?.sessionId, "conv-10");

      const codex = await parseStopHookInput(
        "codex-stop",
        JSON.stringify({ thread_id: "t-7", "last-assistant-message": "Refactored module." }),
      );
      assert.equal(codex?.agent, "codex");
      assert.equal(codex?.rawText, "Refactored module.");

      const pi = await parseStopHookInput(
        "pi-stop",
        JSON.stringify({ sessionId: "pi-1", assistantText: "Pi finished." }),
      );
      assert.equal(pi?.agent, "pi");
      assert.equal(pi?.rawText, "Pi finished.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("condenses and forwards hook payload to daemon, and never throws on errors/malformed stdin", async () => {
    const calls: SpeakRequest[] = [];
    const fakeClient = {
      async ensureDaemon() {
        return true;
      },
      async speak(req: SpeakRequest): Promise<SpeakResponse> {
        calls.push(req);
        return {
          clip: {
            id: "clip-1",
            createdAt: new Date().toISOString(),
            agent: req.agent ?? "claude",
            host: "test",
            text: req.text,
            mimeType: "audio/wav",
            status: "queued",
          },
          audioUrl: "http://127.0.0.1:47821/clips/clip-1/audio",
        };
      },
    };

    const res = await runStopHook("claude-stop", {
      stdinText: JSON.stringify({
        session_id: "sess-1",
        last_assistant_message: "Updated **/Users/me/app/foo.ts**.",
      }),
      env: { REX_SESSION: "rex-s1", REX_BLOCK: "pane-42" },
      cwd: "/tmp/proj",
      config: defaultConfig("/tmp/rex-voice-unused"),
      client: fakeClient,
    });

    assert.equal(res.spoken, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.source, "hook");
    assert.equal(calls[0]?.agent, "claude");
    assert.equal(calls[0]?.sessionId, "rex-s1");
    assert.equal(calls[0]?.blockId, "pane-42");
    assert.equal(calls[0]?.text, "Updated foo.ts.");

    // Ephemeral worker pane suppressed
    const workerRes = await runStopHook("claude-stop", {
      stdinText: JSON.stringify({ last_assistant_message: "Worker done" }),
      env: { REX_AGENT_RUN_ID: "run-ephemeral", REX_AGENT_LIFECYCLE: "ephemeral" },
      client: fakeClient,
    });
    assert.equal(workerRes.spoken, false);
    assert.equal(workerRes.reason, "worker-pane");

    // Persistent rex-agents session speaks normally
    const persistentRes = await runStopHook("agy-stop", {
      stdinText: JSON.stringify({
        fullyIdle: true,
        conversationId: "conv-persistent",
        lastAssistantMessage: "Persistent session finished cleanly.",
      }),
      env: {
        REX_AGENT_RUN_ID: "4e8774ba7154ed7a78d02943",
        REX_AGENT_LIFECYCLE: "persistent",
        REX_AGENT_KIND: "agy",
      },
      cwd: "/tmp/proj",
      config: defaultConfig("/tmp/rex-voice-unused"),
      client: fakeClient,
    });
    assert.equal(persistentRes.spoken, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.agent, "agy");

    // Malformed stdin & throwing client never throw
    const badRes = await runStopHook("codex-stop", {
      stdinText: "{not valid json",
      env: {},
      client: {
        async ensureDaemon() {
          throw new Error("boom");
        },
        async speak() {
          throw new Error("boom");
        },
      },
    });
    assert.equal(badRes.spoken, false);
  });

  it("applies project .rex-voice.json condense/style/summarize and omits rawText when persistRawText is false", async () => {
    const projDir = mkdtempSync(join(tmpdir(), "rex-voice-hook-proj-"));
    try {
      writeFileSync(
        join(projDir, ".rex-voice.json"),
        JSON.stringify({
          condense: "auto",
          style: "alert",
          summarize: { maxSpokenChars: 90 },
          persistRawText: false,
        }),
        "utf8",
      );

      const calls: SpeakRequest[] = [];
      const fakeClient = {
        async ensureDaemon() {
          return true;
        },
        async speak(req: SpeakRequest): Promise<SpeakResponse> {
          calls.push(req);
          return {
            clip: {
              id: "clip-proj",
              createdAt: new Date().toISOString(),
              agent: req.agent ?? "claude",
              host: "test",
              text: req.text,
              mimeType: "audio/wav",
              status: "queued",
            },
            audioUrl: "http://127.0.0.1:47821/clips/clip-proj/audio",
          };
        },
      };

      const raw =
        "First sentence explains the release check finished cleanly. Second sentence adds lots of extra deployment details that should be trimmed by the project maxSpokenChars setting.";
      const res = await runStopHook("claude-stop", {
        stdinText: JSON.stringify({ session_id: "s-proj", last_assistant_message: raw }),
        env: { REX_SESSION: "rex-s1", REX_BLOCK: "pane-1" },
        cwd: projDir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });

      assert.equal(res.spoken, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.rawText, undefined);
      assert.equal(calls[0]?.condense, "never");
      assert.ok((calls[0]?.text.length ?? 0) <= 90);
    } finally {
      rmSync(projDir, { recursive: true, force: true });
    }
  });

  it("prefers hook payload cwd and workspacePaths over hook process cwd", async () => {
    const hookDir = mkdtempSync(join(tmpdir(), "rex-voice-hook-config-"));
    const projDir = mkdtempSync(join(tmpdir(), "rex-voice-hook-workspace-"));
    try {
      writeFileSync(
        join(projDir, ".rex-voice.json"),
        JSON.stringify({ persistRawText: false }),
        "utf8",
      );

      const calls: SpeakRequest[] = [];
      const fakeClient = {
        async ensureDaemon() {
          return true;
        },
        async speak(req: SpeakRequest): Promise<SpeakResponse> {
          calls.push(req);
          return {
            clip: {
              id: "clip-cwd",
              createdAt: new Date().toISOString(),
              agent: req.agent ?? "agy",
              host: "test",
              text: req.text,
              mimeType: "audio/wav",
              status: "queued",
            },
            audioUrl: "http://127.0.0.1:47821/clips/clip-cwd/audio",
          };
        },
      };

      const res = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({
          fullyIdle: true,
          conversationId: "conv-cwd",
          cwd: projDir,
          lastAssistantMessage: "Release checks passed.",
        }),
        env: {},
        cwd: hookDir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });

      assert.equal(res.spoken, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.cwd, projDir);
      assert.equal(calls[0]?.rawText, undefined);

      const fromWorkspace = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({
          fullyIdle: true,
          workspacePaths: ["/Users/dev/my-app", "/Users/dev/other"],
          lastAssistantMessage: "Done.",
        }),
      );
      assert.equal(fromWorkspace?.cwd, "/Users/dev/my-app");
    } finally {
      rmSync(hookDir, { recursive: true, force: true });
      rmSync(projDir, { recursive: true, force: true });
    }
  });

  it("suppresses subagent stop hooks by default and allows opt-in via env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-subagent-test-"));
    try {
      const subagentTranscript = join(dir, "subagent.jsonl");
      writeFileSync(
        subagentTranscript,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content:
              "The following is a <SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-1 priority=MESSAGE_PRIORITY_HIGH content=Check repo",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Done and reported to parent agent.",
          }),
        ].join("\n"),
      );

      const userTranscript = join(dir, "user.jsonl");
      writeFileSync(
        userTranscript,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content: "Welcome to the workspace.",
          }),
          JSON.stringify({
            step_index: 1,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content: "Fix the bug",
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Fixed the bug.",
          }),
        ].join("\n"),
      );

      const calls: SpeakRequest[] = [];
      const fakeClient = {
        async ensureDaemon() {
          return true;
        },
        async speak(req: SpeakRequest): Promise<SpeakResponse> {
          calls.push(req);
          return {
            clip: {
              id: "clip-sub",
              createdAt: new Date().toISOString(),
              agent: req.agent ?? "agy",
              host: "test",
              text: req.text,
              mimeType: "audio/wav",
              status: "queued",
            },
            audioUrl: "http://127.0.0.1:47821/clips/clip-sub/audio",
          };
        },
      };

      // Antigravity subagent transcript is suppressed by default.
      const subRes = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({
          fullyIdle: true,
          conversationId: "sub-1",
          transcriptPath: subagentTranscript,
        }),
        env: {},
        cwd: dir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });
      assert.equal(subRes.spoken, false);
      assert.equal(subRes.reason, "subagent");
      assert.equal(calls.length, 0);

      // Explicit payload markers also suppress subagents.
      const payloadSubRes = await runStopHook("claude-stop", {
        stdinText: JSON.stringify({
          hook_event_name: "SubagentStop",
          agent_id: "sub-9",
          last_assistant_message: "Done.",
        }),
        env: {},
        cwd: dir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });
      assert.equal(payloadSubRes.spoken, false);
      assert.equal(payloadSubRes.reason, "subagent");
      assert.equal(calls.length, 0);

      // Opt-in override allows subagent speech.
      const allowedRes = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({
          fullyIdle: true,
          conversationId: "sub-1",
          transcriptPath: subagentTranscript,
        }),
        env: { REX_VOICE_ALLOW_SUBAGENT: "1" },
        cwd: dir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });
      assert.equal(allowedRes.spoken, true);
      assert.equal(calls.length, 1);

      // Normal user transcript (even with a SessionStart system message) still speaks.
      const userRes = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({
          fullyIdle: true,
          conversationId: "user-1",
          transcriptPath: userTranscript,
        }),
        env: {},
        cwd: dir,
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: fakeClient,
      });
      assert.equal(userRes.spoken, true);
      assert.equal(calls.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
