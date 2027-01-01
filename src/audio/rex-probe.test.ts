import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildSessionDeepLink,
  isWorkerPane,
  parseRexSpeakerStatus,
  RexProbe,
} from "./rex-probe.js";

test("parseRexSpeakerStatus parses real column-aligned rex speaker status (idle)", () => {
  const sample = [
    "backend    coreaudio_driver",
    "ready      yes",
    "device     Rex Speaker",
    "playing    no",
    "source     none",
  ].join("\n");

  const status = parseRexSpeakerStatus(sample);
  assert.deepEqual(status, {
    available: true,
    ready: true,
    device: "Rex Speaker",
    streaming: false,
    playing: false,
  });
});

test("parseRexSpeakerStatus parses colon-separated active streaming output", () => {
  const sample = [
    "backend: coreaudio_driver",
    "ready: yes",
    "device: Rex Speaker",
    "playing: yes",
    "source: client:iphone-15-pro",
  ].join("\n");

  const status = parseRexSpeakerStatus(sample);
  assert.deepEqual(status, {
    available: true,
    ready: true,
    device: "Rex Speaker",
    streaming: true,
    clientId: "client:iphone-15-pro",
    playing: true,
  });
});

test("parseRexSpeakerStatus parses real column-aligned active streaming parenthetical format", () => {
  const streamingYes = [
    "backend    coreaudio_driver",
    "ready      yes",
    "device     Rex Speaker",
    "playing    no",
    "source     client:01a2b441-68bb-7778-aea2-1bf7a2bf3b5c (streaming: yes)",
  ].join("\n");

  assert.deepEqual(parseRexSpeakerStatus(streamingYes), {
    available: true,
    ready: true,
    device: "Rex Speaker",
    streaming: true,
    clientId: "client:01a2b441-68bb-7778-aea2-1bf7a2bf3b5c",
    playing: false,
  });

  const streamingNo = [
    "backend    coreaudio_driver",
    "ready      yes",
    "device     Rex Speaker",
    "playing    no",
    "source     client:01a2b441-68bb-7778-aea2-1bf7a2bf3b5c (streaming: no)",
  ].join("\n");

  assert.deepEqual(parseRexSpeakerStatus(streamingNo), {
    available: true,
    ready: true,
    device: "Rex Speaker",
    streaming: false,
    clientId: "client:01a2b441-68bb-7778-aea2-1bf7a2bf3b5c",
    playing: false,
  });
});

test("parseRexSpeakerStatus handles not-ready and empty output", () => {
  const notReady = parseRexSpeakerStatus("ready      no\ndevice     none\nplaying    no\nsource     none\n");
  assert.deepEqual(notReady, {
    available: true,
    ready: false,
    streaming: false,
    playing: false,
  });

  const empty = parseRexSpeakerStatus("");
  assert.deepEqual(empty, {
    available: false,
    ready: false,
    streaming: false,
    playing: false,
  });
});

test("RexProbe.getSpeakerStatus never throws when rex binary is missing or fails", async () => {
  const probe = new RexProbe({
    runner: async () => {
      throw new Error("ENOENT: rex not found");
    },
  });

  const status = await probe.getSpeakerStatus();
  assert.deepEqual(status, {
    available: false,
    ready: false,
    streaming: false,
    playing: false,
  });
});

test("RexProbe.getSpeakerStatus parses mocked runner stdout", async () => {
  const probe = new RexProbe({
    runner: async (_file, args) => {
      if (args[0] === "api") {
        return {
          stdout: JSON.stringify({
            sessions: [
              { session_id: "session:idle-1" },
              { session_id: "session:active-2" },
            ],
          }),
          stderr: "",
        };
      }
      assert.ok(args.includes("speaker"));
      assert.ok(args.includes("status"));
      if (args.includes("session:active-2")) {
        return {
          stdout:
            "backend    coreaudio_driver\nready      yes\ndevice     Rex Speaker\nplaying    no\nsource     client:iphone (streaming: yes)\n",
          stderr: "",
        };
      }
      return {
        stdout: "backend    coreaudio_driver\nready      yes\ndevice     Rex Speaker\nplaying    no\nsource     none\n",
        stderr: "",
      };
    },
  });

  const status = await probe.getSpeakerStatus();
  assert.equal(status.available, true);
  assert.equal(status.ready, true);
  assert.equal(status.device, "Rex Speaker");
  assert.equal(status.streaming, true);
  assert.equal(status.clientId, "client:iphone");
  assert.equal(status.playing, false);
});

test("isWorkerPane detects rex-agents worker panes, allows persistent/taken-over sessions, and respects REX_VOICE_ALLOW_WORKER", () => {
  assert.equal(isWorkerPane({}), false);
  assert.equal(isWorkerPane({ REX_AGENT_LIFECYCLE: "persistent", REX_AGENT_DEPTH: "1" }), false);
  assert.equal(
    isWorkerPane({
      REX_AGENT_RUN_ID: "4e8774ba7154ed7a78d02943",
      REX_AGENT_NAME: "spotify-alt",
      REX_AGENT_KIND: "agy",
      REX_AGENT_LIFECYCLE: "persistent",
      REX_AGENT_DEPTH: "1",
    }),
    false,
  );

  assert.equal(isWorkerPane({ REX_AGENT_WORKER: "1" }), true);
  assert.equal(isWorkerPane({ REX_AGENTS_WORKER: "true" }), true);
  assert.equal(isWorkerPane({ REX_WORKER_ID: "worker-42" }), true);
  assert.equal(isWorkerPane({ REX_AGENT_ROLE: "worker" }), true);
  assert.equal(isWorkerPane({ REX_AGENT_LIFECYCLE: "ephemeral" }), true);
  assert.equal(
    isWorkerPane({
      REX_AGENT_RUN_ID: "ffd849d00fc48decb315aa39",
      REX_AGENT_LIFECYCLE: "ephemeral",
    }),
    true,
  );
  assert.equal(isWorkerPane({ REX_AGENT_RUN_ID: "ffd849d00fc48decb315aa39" }), true);

  assert.equal(isWorkerPane({ REX_AGENT_WORKER: "0" }), false);
  assert.equal(
    isWorkerPane({
      REX_AGENT_WORKER: "1",
      REX_WORKER_ID: "worker-42",
      REX_VOICE_ALLOW_WORKER: "1",
    }),
    false,
  );

  const stateDir = mkdtempSync(join(tmpdir(), "rex-agents-state-"));
  try {
    const runId = "ffd849d00fc48decb315aa39";
    const workerDir = join(stateDir, "workers", runId);
    mkdirSync(workerDir, { recursive: true });
    assert.equal(
      isWorkerPane({
        REX_AGENT_RUN_ID: runId,
        REX_AGENT_LIFECYCLE: "ephemeral",
        REX_AGENTS_STATE_DIR: stateDir,
      }),
      true,
    );
    writeFileSync(join(workerDir, "taken_over"), "1\n", "utf8");
    assert.equal(
      isWorkerPane({
        REX_AGENT_RUN_ID: runId,
        REX_AGENT_LIFECYCLE: "ephemeral",
        REX_AGENTS_STATE_DIR: stateDir,
      }),
      false,
    );
    // Reject path traversal in REX_AGENT_RUN_ID
    assert.equal(
      isWorkerPane({
        REX_AGENT_RUN_ID: "../taken_over",
        REX_AGENT_LIFECYCLE: "ephemeral",
        REX_AGENTS_STATE_DIR: stateDir,
      }),
      true,
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("buildSessionDeepLink builds rex://session/<id> and strips session: prefix", () => {
  assert.equal(
    buildSessionDeepLink("session:01a27abc-627a-785e-96d4-acf668054eda", "block:01a2b235"),
    "rex://session/01a27abc-627a-785e-96d4-acf668054eda",
  );
  assert.equal(
    buildSessionDeepLink("01a27abc-627a-785e-96d4-acf668054eda"),
    "rex://session/01a27abc-627a-785e-96d4-acf668054eda",
  );
  assert.equal(buildSessionDeepLink("session:"), undefined);
  assert.equal(buildSessionDeepLink("   "), undefined);
  assert.equal(buildSessionDeepLink(undefined), undefined);
});
