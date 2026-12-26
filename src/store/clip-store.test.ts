import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ClipRecord } from "../types.js";
import { ClipStore } from "./clip-store.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "rex-voice-store-test-"));
}

function makeClip(overrides: Partial<ClipRecord> & { id: string }): ClipRecord {
  return {
    createdAt: new Date().toISOString(),
    agent: "claude",
    host: "mac-mini",
    text: `Clip ${overrides.id}`,
    mimeType: "audio/wav",
    status: "queued",
    ...overrides,
  };
}

describe("ClipStore", () => {
  it("handles missing dataDir safely and persists atomically without temp files", () => {
    const root = makeTempDir();
    try {
      const dataDir = join(root, "nested", "data");
      const store = new ClipStore(dataDir);
      assert.deepEqual(store.list(), []);
      assert.equal(store.latest(), undefined);

      const added = store.add(makeClip({ id: "c1", text: "Hello world", status: "played" }));
      assert.equal(added.id, "c1");
      assert.equal(store.get("c1")?.text, "Hello world");

      // No leftover .tmp files in dataDir.
      const files = readdirSync(dataDir);
      assert.ok(files.includes("clips.json"));
      assert.equal(
        files.filter((f) => f.endsWith(".tmp")).length,
        0,
        "atomic rename should leave no .tmp files",
      );

      // Re-open store from disk.
      const reloaded = new ClipStore(dataDir);
      assert.equal(reloaded.get("c1")?.text, "Hello world");
      assert.equal(reloaded.latest()?.id, "c1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports update, filtering by status/agent/sessionId, limit, and latest", () => {
    const root = makeTempDir();
    try {
      const store = new ClipStore(root);
      store.add(makeClip({ id: "c1", agent: "claude", sessionId: "s1", status: "played" }));
      store.add(makeClip({ id: "c2", agent: "codex", sessionId: "s1", status: "unheard" }));
      store.add(makeClip({ id: "c3", agent: "claude", sessionId: "s2", status: "unheard" }));

      // Newest first.
      assert.deepEqual(
        store.list().map((c) => c.id),
        ["c3", "c2", "c1"],
      );
      assert.deepEqual(
        store.list({ limit: 2 }).map((c) => c.id),
        ["c3", "c2"],
      );
      assert.deepEqual(
        store.list({ agent: "claude" }).map((c) => c.id),
        ["c3", "c1"],
      );
      assert.deepEqual(
        store.list({ status: "unheard" }).map((c) => c.id),
        ["c3", "c2"],
      );
      assert.deepEqual(
        store.list({ sessionId: "s1", status: "unheard" }).map((c) => c.id),
        ["c2"],
      );
      assert.equal(store.latest({ agent: "codex" })?.id, "c2");

      const updated = store.update("c2", { status: "played", sink: "local" });
      assert.equal(updated?.status, "played");
      assert.equal(updated?.sink, "local");
      assert.equal(store.get("c2")?.status, "played");
      assert.equal(store.update("missing", { status: "failed" }), undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("tracks spoken turns persistently across reloads", () => {
    const root = makeTempDir();
    try {
      const store = new ClipStore(root);
      assert.equal(store.hasTurnSpoken("turn-1"), false);
      store.markTurnSpoken("turn-1", "clip-42");
      assert.equal(store.hasTurnSpoken("turn-1"), true);
      assert.equal(store.getTurnClipId("turn-1"), "clip-42");

      const reloaded = new ClipStore(root);
      assert.equal(reloaded.hasTurnSpoken("turn-1"), true);
      assert.equal(reloaded.getTurnClipId("turn-1"), "clip-42");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prunes oldest clips and deletes their audio files on disk", () => {
    const root = makeTempDir();
    try {
      const store = new ClipStore(root);
      const paths: Record<string, string> = {};
      for (const id of ["c1", "c2", "c3", "c4"]) {
        const audioPath = store.clipAudioPath(id, "wav");
        writeFileSync(audioPath, `audio-${id}`);
        paths[id] = audioPath;
        store.add(makeClip({ id, audioPath }));
        store.markTurnSpoken(`turn-${id}`, id);
      }

      const pruned = store.prune(2);
      assert.deepEqual(
        pruned.map((c) => c.id),
        ["c2", "c1"],
      );
      assert.deepEqual(
        store.list().map((c) => c.id),
        ["c4", "c3"],
      );

      // Audio files for pruned clips are removed; kept clips remain.
      assert.equal(existsSync(paths.c1!), false);
      assert.equal(existsSync(paths.c2!), false);
      assert.equal(existsSync(paths.c3!), true);
      assert.equal(existsSync(paths.c4!), true);

      // Pruned turn keys are cleaned up too.
      assert.equal(store.hasTurnSpoken("turn-c1"), false);
      assert.equal(store.hasTurnSpoken("turn-c4"), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
