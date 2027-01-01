import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultConfig } from "../config.js";
import type { CueRequest, CueResponse, SpeakRequest, SpeakResponse } from "../types.js";
import {
  decideStopHookAction,
  getEffectiveTurnText,
  parseStopHookInput,
  resolveSubagentPolicy,
  runStopHook,
  type StopHookClient,
} from "./stop-hook.js";

function createFakeClient(): {
  client: StopHookClient;
  speakCalls: SpeakRequest[];
  cueCalls: CueRequest[];
} {
  const speakCalls: SpeakRequest[] = [];
  const cueCalls: CueRequest[] = [];
  const client: StopHookClient = {
    async ensureDaemon() {
      return true;
    },
    async speak(req: SpeakRequest): Promise<SpeakResponse> {
      speakCalls.push(req);
      return {
        clip: {
          id: "clip-test",
          createdAt: new Date().toISOString(),
          agent: req.agent ?? "agy",
          host: "test",
          text: req.text,
          mimeType: "audio/wav",
          status: "queued",
        },
        audioUrl: "http://127.0.0.1:47821/clips/clip-test/audio",
      };
    },
    async playCue(req: CueRequest): Promise<CueResponse> {
      cueCalls.push(req);
      return { ok: true, cue: req.cue, played: true, sink: "local" };
    },
  };
  return { client, speakCalls, cueCalls };
}

describe("modular harness adapters and subagent ingestion policy", () => {
  it("extracts Antigravity send_message reports via sibling transcript_full.jsonl and respects turn boundaries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-agy-adapter-"));
    try {
      const tp = join(dir, "transcript.jsonl");
      const fullTp = join(dir, "transcript_full.jsonl");

      writeFileSync(
        tp,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-42 priority=HIGH content=Audit hooks",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [
              {
                name: "send_message",
                args: {
                  Recipient: '"parent-conv-42"',
                  Message: '"All 14 hook tests passed after refactoring.\n<truncated 120 bytes>',
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Done and reported to parent agent.",
          }),
        ].join("\n"),
      );

      writeFileSync(
        fullTp,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-42 priority=HIGH content=Audit hooks",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [
              {
                name: "send_message",
                args: {
                  Recipient: "parent-conv-42",
                  Message: "All 14 hook tests passed after refactoring. Zero regressions in Go or TypeScript.",
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Done and reported to parent agent.",
          }),
        ].join("\n"),
      );

      const turn = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({ fullyIdle: true, conversationId: "sub-9", transcriptPath: tp }),
      );
      assert.equal(turn?.isSubagent, true);
      assert.equal(turn?.subagent?.detectedBy, "agy-transcript");
      assert.equal(turn?.subagent?.parentId, "parent-conv-42");
      assert.equal(
        turn?.subagent?.reportText,
        "All 14 hook tests passed after refactoring. Zero regressions in Go or TypeScript.",
      );
      assert.equal(
        getEffectiveTurnText(turn),
        "All 14 hook tests passed after refactoring. Zero regressions in Go or TypeScript.",
      );

      // Without transcript_full.jsonl, cleans truncated JSON-quoted Message and produces a distinct turnKey.
      const singleDir = mkdtempSync(join(tmpdir(), "rex-voice-agy-single-"));
      try {
        const singleTp = join(singleDir, "transcript.jsonl");
        writeFileSync(
          singleTp,
          [
            JSON.stringify({
              step_index: 0,
              source: "SYSTEM",
              type: "SYSTEM_MESSAGE",
              content: "[Message] sender=parent-conv-42 content=Task 2",
            }),
            JSON.stringify({
              step_index: 1,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              tool_calls: [
                {
                  name: "send_message",
                  args: {
                    Recipient: '"parent-conv-42"',
                    Message: '"Second report body.\n<truncated 12 bytes>',
                  },
                },
              ],
            }),
            JSON.stringify({
              step_index: 2,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              content: "Done and reported to parent agent.",
            }),
          ].join("\n"),
        );

        const secondTurn = await parseStopHookInput(
          "agy-stop",
          JSON.stringify({ fullyIdle: true, conversationId: "sub-9", transcriptPath: singleTp }),
        );
        assert.equal(secondTurn?.subagent?.reportText, "Second report body.");
        assert.notEqual(secondTurn?.turnKey, turn?.turnKey);
      } finally {
        rmSync(singleDir, { recursive: true, force: true });
      }

      // Multi-turn boundary: turn 2 without send_message must not replay turn 1's report.
      const multiTp = join(dir, "multi.jsonl");
      writeFileSync(
        multiTp,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content: "[Message] sender=parent-conv-42 content=Turn 1",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "send_message", args: { Recipient: "parent-conv-42", Message: "Turn 1 report" } },
            ],
          }),
          JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "Sent." }),
          JSON.stringify({
            step_index: 3,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content: "[Message] sender=parent-conv-42 content=Turn 2",
          }),
          JSON.stringify({
            step_index: 4,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Turn 2 direct reply.",
          }),
        ].join("\n"),
      );
      const multiTurn = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({ fullyIdle: true, conversationId: "sub-multi", transcriptPath: multiTp }),
      );
      assert.equal(multiTurn?.isSubagent, true);
      assert.equal(multiTurn?.subagent?.reportText, undefined);
      assert.equal(getEffectiveTurnText(multiTurn), "Turn 2 direct reply.");

      // Normal user parent calling send_message to a subagent stays non-subagent and keeps its own reply.
      const parentTp = join(dir, "parent.jsonl");
      writeFileSync(
        parentTp,
        [
          JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Delegate task" }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [{ name: "send_message", args: { Recipient: "child-1", Message: "Delegated prompt" } }],
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Subagent is running.",
          }),
        ].join("\n"),
      );
      const parentTurn = await parseStopHookInput(
        "agy-stop",
        JSON.stringify({ fullyIdle: true, conversationId: "parent-1", transcriptPath: parentTp }),
      );
      assert.equal(parentTurn?.isSubagent, false);
      assert.equal(getEffectiveTurnText(parentTurn), "Subagent is running.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Claude sidechain, Codex session_meta subagent vs fork, and Pi forked sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-multi-adapter-"));
    try {
      // Claude sidechain via agent_transcript_path
      const claudeSub = join(dir, "claude-sub.jsonl");
      writeFileSync(
        claudeSub,
        [
          JSON.stringify({ isSidechain: true, cwd: "/tmp/claude-proj", type: "user", message: { role: "user", content: "Check" } }),
          JSON.stringify({
            isSidechain: true,
            cwd: "/tmp/claude-proj",
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "Docs checked." }] },
          }),
        ].join("\n"),
      );
      const claudeTurn = await parseStopHookInput(
        "claude-stop",
        JSON.stringify({ session_id: "c1", agent_transcript_path: claudeSub }),
      );
      assert.equal(claudeTurn?.isSubagent, true);
      assert.equal(claudeTurn?.subagent?.detectedBy, "claude-sidechain");
      assert.equal(claudeTurn?.cwd, "/tmp/claude-proj");

      // Codex subagent via session_meta.payload.source.subagent
      const codexSub = join(dir, "codex-sub.jsonl");
      writeFileSync(
        codexSub,
        [
          JSON.stringify({
            type: "session_meta",
            payload: {
              id: "t-sub",
              cwd: "/tmp/codex-proj",
              source: { subagent: { thread_spawn: { parent_thread_id: "t-parent", agent_role: "reviewer" } } },
            },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Review finished." } }),
        ].join("\n"),
      );
      const codexTurn = await parseStopHookInput(
        "codex-stop",
        JSON.stringify({ thread_id: "t-sub", rollout_path: codexSub }),
      );
      assert.equal(codexTurn?.isSubagent, true);
      assert.equal(codexTurn?.subagent?.detectedBy, "codex-session-meta");
      assert.equal(codexTurn?.subagent?.parentId, "t-parent");
      assert.equal(codexTurn?.subagent?.role, "reviewer");
      assert.equal(codexTurn?.cwd, "/tmp/codex-proj");

      // Codex manual CLI fork is NOT treated as a subagent
      const codexFork = join(dir, "codex-fork.jsonl");
      writeFileSync(
        codexFork,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id: "t-fork", cwd: "/tmp/codex-proj", source: "cli", forked_from_id: "t-orig" },
          }),
          JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "Forked reply." } }),
        ].join("\n"),
      );
      const codexForkTurn = await parseStopHookInput(
        "codex-stop",
        JSON.stringify({ thread_id: "t-fork", rollout_path: codexFork }),
      );
      assert.equal(codexForkTurn?.isSubagent, false);

      // Pi /fork session with parentSession is NOT treated as a subagent, and inherits session cwd
      const piFork = join(dir, "pi-fork.jsonl");
      writeFileSync(
        piFork,
        [
          JSON.stringify({
            type: "session",
            version: 3,
            id: "p-fork",
            cwd: "/tmp/pi-proj",
            parentSession: "/tmp/parent.jsonl",
          }),
          JSON.stringify({
            type: "message",
            message: { role: "assistant", content: [{ type: "text", text: "Pi forked reply." }] },
          }),
        ].join("\n"),
      );
      const piTurn = await parseStopHookInput(
        "pi-stop",
        JSON.stringify({ session_id: "p-fork", transcript_path: piFork }),
      );
      assert.equal(piTurn?.isSubagent, false);
      assert.equal(piTurn?.cwd, "/tmp/pi-proj");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces REX_VOICE_SUBAGENT_MODE=suppress|cue|speak uniformly across subagents and worker panes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-policy-test-"));
    try {
      const tp = join(dir, "transcript.jsonl");
      writeFileSync(
        tp,
        [
          JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "SYSTEM_MESSAGE",
            content: "[Message] sender=parent-1 content=Run audit",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [
              { name: "send_message", args: { Recipient: "parent-1", Message: "Audit passed with zero issues." } },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            content: "Done and reported to parent agent.",
          }),
        ].join("\n"),
      );

      assert.equal(resolveSubagentPolicy({}), "suppress");
      assert.equal(resolveSubagentPolicy({ REX_VOICE_ALLOW_SUBAGENT: "1" }), "speak");
      assert.equal(
        resolveSubagentPolicy({ REX_VOICE_SUBAGENT_MODE: "suppress", REX_VOICE_ALLOW_SUBAGENT: "1" }),
        "suppress",
      );
      assert.equal(resolveSubagentPolicy({ REX_VOICE_SUBAGENT_MODE: "cue" }), "cue");

      const stdinText = JSON.stringify({
        fullyIdle: true,
        conversationId: "sub-1",
        cwd: dir,
        transcriptPath: tp,
      });

      // Cue mode plays "done" earcon for subagent
      const cueHarness = createFakeClient();
      const cueRes = await runStopHook("agy-stop", {
        stdinText,
        env: { REX_VOICE_SUBAGENT_MODE: "cue", REX_BLOCK: "pane-7" },
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: cueHarness.client,
      });
      assert.equal(cueRes.spoken, false);
      assert.equal(cueRes.cued, true);
      assert.equal(cueRes.reason, "subagent-cue");
      assert.equal(cueHarness.cueCalls.length, 1);
      assert.equal(cueHarness.cueCalls[0]?.cue, "done");
      assert.equal(cueHarness.cueCalls[0]?.blockId, "pane-7");

      // Cue mode on worker pane skips fullyIdle=false and plays cue on idle turn
      const workerCue = createFakeClient();
      const nonIdleRes = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({ fullyIdle: false, lastAssistantMessage: "Working..." }),
        env: { REX_AGENT_WORKER: "1", REX_VOICE_SUBAGENT_MODE: "cue" },
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: workerCue.client,
      });
      assert.equal(nonIdleRes.cued, undefined);
      assert.equal(workerCue.cueCalls.length, 0);

      const idleWorkerRes = await runStopHook("agy-stop", {
        stdinText: JSON.stringify({ fullyIdle: true, cwd: dir, lastAssistantMessage: "Worker finished." }),
        env: { REX_AGENT_WORKER: "1", REX_VOICE_SUBAGENT_MODE: "cue" },
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: workerCue.client,
      });
      assert.equal(idleWorkerRes.cued, true);
      assert.equal(idleWorkerRes.reason, "worker-pane-cue");
      assert.equal(workerCue.cueCalls.length, 1);

      // Speak mode speaks the substantive send_message report instead of the lukewarm stub
      const speakHarness = createFakeClient();
      const speakRes = await runStopHook("agy-stop", {
        stdinText,
        env: { REX_VOICE_SUBAGENT_MODE: "speak" },
        config: defaultConfig("/tmp/rex-voice-unused"),
        client: speakHarness.client,
      });
      assert.equal(speakRes.spoken, true);
      assert.equal(speakHarness.speakCalls.length, 1);
      assert.equal(speakHarness.speakCalls[0]?.text, "Audit passed with zero issues.");

      // Pure decision check for worker pane with REX_VOICE_ALLOW_SUBAGENT=1
      const normalTurn = await parseStopHookInput(
        "claude-stop",
        JSON.stringify({ session_id: "w-1", last_assistant_message: "Worker report." }),
      );
      const decision = decideStopHookAction(normalTurn, {
        REX_AGENT_WORKER: "1",
        REX_VOICE_ALLOW_SUBAGENT: "1",
      });
      assert.equal(decision.action, "speak");
      assert.equal(decision.text, "Worker report.");

      // Global config audio.subagentMode and audio.subagentCue apply when env is unset
      const globalCueCfg = defaultConfig("/tmp/rex-voice-unused");
      globalCueCfg.audio.subagentMode = "cue";
      globalCueCfg.audio.subagentCue = "success";
      const globalCueHarness = createFakeClient();
      const globalCueRes = await runStopHook("agy-stop", {
        stdinText,
        env: {},
        config: globalCueCfg,
        client: globalCueHarness.client,
      });
      assert.equal(globalCueRes.cued, true);
      assert.equal(globalCueHarness.cueCalls.length, 1);
      assert.equal(globalCueHarness.cueCalls[0]?.cue, "success");

      // Project .rex-voice.json subagentMode/subagentCue overrides global config, and env overrides project
      const projDir = mkdtempSync(join(tmpdir(), "rex-voice-subagent-proj-"));
      try {
        writeFileSync(
          join(projDir, ".rex-voice.json"),
          JSON.stringify({ subagentMode: "cue", subagentCue: "info" }),
          "utf8",
        );
        const projStdin = JSON.stringify({
          fullyIdle: true,
          conversationId: "sub-proj",
          cwd: projDir,
          transcriptPath: tp,
        });

        const projCueHarness = createFakeClient();
        const projCueRes = await runStopHook("agy-stop", {
          stdinText: projStdin,
          env: {},
          config: defaultConfig("/tmp/rex-voice-unused"),
          client: projCueHarness.client,
        });
        assert.equal(projCueRes.cued, true);
        assert.equal(projCueHarness.cueCalls.length, 1);
        assert.equal(projCueHarness.cueCalls[0]?.cue, "info");

        const envOverrideHarness = createFakeClient();
        const envOverrideRes = await runStopHook("agy-stop", {
          stdinText: projStdin,
          env: { REX_VOICE_SUBAGENT_MODE: "speak" },
          config: defaultConfig("/tmp/rex-voice-unused"),
          client: envOverrideHarness.client,
        });
        assert.equal(envOverrideRes.spoken, true);
        assert.equal(envOverrideHarness.speakCalls.length, 1);
      } finally {
        rmSync(projDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
