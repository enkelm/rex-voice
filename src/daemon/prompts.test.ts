import assert from "node:assert/strict";
import test from "node:test";
import type { PromptRecord } from "../types.js";
import { PromptStore, type PromptChangeKind } from "./prompts.js";

test("PromptStore create, attachClip, respond, list, and pendingCount", () => {
  const events: Array<{ id: string; status: string; kind: PromptChangeKind }> = [];
  const store = new PromptStore({
    defaultTimeoutMs: 60_000,
    onChange: (prompt, kind) => {
      events.push({ id: prompt.id, status: prompt.status, kind });
    },
  });

  try {
    const p1 = store.create({
      question: "Deploy to production?",
      choices: ["Approve", "Reject", "  "],
      agent: "claude",
      sessionId: "sess-1",
      blockId: "blk-1",
      cwd: "/tmp/app",
    });

    assert.equal(p1.status, "pending");
    assert.deepEqual(p1.choices, ["Approve", "Reject"]);
    assert.equal(p1.agent, "claude");
    assert.equal(store.pendingCount(), 1);

    const attached = store.attachClip(p1.id, "clip-1");
    assert.equal(attached?.clipId, "clip-1");
    assert.equal(store.get(p1.id)?.clipId, "clip-1");
    assert.equal(store.attachClip("missing-id", "clip-2"), undefined);

    const p2 = store.create({
      question: "Run migrations?",
      agent: "codex",
    });
    assert.equal(store.pendingCount(), 2);

    // Newest first ordering + limit + status filters.
    const all = store.list();
    assert.deepEqual(
      all.map((p) => p.id),
      [p2.id, p1.id],
    );
    assert.deepEqual(
      store.list({ limit: 1 }).map((p) => p.id),
      [p2.id],
    );

    const res = store.respond(p1.id, "  Approve  ", "ntfy");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.prompt.status, "answered");
      assert.equal(res.prompt.answer, "Approve");
      assert.equal(res.prompt.answeredBy, "ntfy");
      assert.ok(res.prompt.answeredAt);
    }

    assert.equal(store.pendingCount(), 1);
    assert.deepEqual(
      store.list({ status: "answered" }).map((p) => p.id),
      [p1.id],
    );
    assert.deepEqual(
      store.list({ status: "pending" }).map((p) => p.id),
      [p2.id],
    );

    assert.deepEqual(events, [
      { id: p1.id, status: "pending", kind: "created" },
      { id: p1.id, status: "pending", kind: "updated" },
      { id: p2.id, status: "pending", kind: "created" },
      { id: p1.id, status: "answered", kind: "resolved" },
    ]);
  } finally {
    store.dispose();
  }
});

test("PromptStore resolves concurrent waiters and respects per-waiter timeout", async () => {
  const store = new PromptStore();

  try {
    const prompt = store.create({
      question: "Merge PR #42?",
      timeoutMs: 10_000,
    });

    // Waiter with short timeout resolves early with pending status while prompt stays pending.
    const early = await store.waitForResolution(prompt.id, 30);
    assert.equal(early?.status, "pending");
    assert.equal(store.pendingCount(), 1);

    // Two concurrent waiters resolve together when answered.
    const w1 = store.waitForResolution(prompt.id);
    const w2 = store.waitForResolution(prompt.id, 5_000);

    setTimeout(() => {
      store.respond(prompt.id, "Yes, merge it", "web-ui");
    }, 25);

    const [r1, r2] = await Promise.all([w1, w2]);
    assert.equal(r1?.status, "answered");
    assert.equal(r1?.answer, "Yes, merge it");
    assert.equal(r2?.status, "answered");
    assert.equal(r2?.answeredBy, "web-ui");

    // Calling waitForResolution after resolution resolves immediately.
    const immediate = await store.waitForResolution(prompt.id);
    assert.equal(immediate?.status, "answered");

    // Unknown ID resolves immediately to undefined.
    assert.equal(await store.waitForResolution("unknown-prompt"), undefined);
  } finally {
    store.dispose();
  }
});

test("PromptStore expires prompts on timeout and notifies waiters + onChange", async () => {
  const resolved: PromptRecord[] = [];
  const store = new PromptStore({
    onChange: (prompt, kind) => {
      if (kind === "resolved") resolved.push(prompt);
    },
  });

  try {
    const prompt = store.create({
      question: "Continue?",
      timeoutMs: 60,
    });

    const waited = await store.waitForResolution(prompt.id, 2_000);
    assert.equal(waited?.status, "timed_out");
    assert.equal(store.pendingCount(), 0);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.id, prompt.id);
    assert.equal(resolved[0]?.status, "timed_out");

    // Responding after timeout returns already-resolved without overwriting.
    const late = store.respond(prompt.id, "Too late");
    assert.equal(late.ok, false);
    if (!late.ok) {
      assert.equal(late.reason, "already-resolved");
      assert.equal(late.prompt?.status, "timed_out");
      assert.equal(late.prompt?.answer, undefined);
    }

    // Awaiting expiry with no per-waiter timeout must still resolve on expiry.
    const prompt2 = store.create({
      question: "Continue without waiter timeout?",
      timeoutMs: 40,
    });
    const waited2 = await store.waitForResolution(prompt2.id);
    assert.equal(waited2?.status, "timed_out");
    assert.equal(store.pendingCount(), 0);
  } finally {
    store.dispose();
  }
});

test("PromptStore handles already-resolved, not-found, cancel, pruning, and dispose", async () => {
  const store = new PromptStore({ maxHistory: 3 });

  try {
    // Not found
    const missing = store.respond("non-existent", "Yes");
    assert.deepEqual(missing, { ok: false, reason: "not-found" });
    assert.equal(store.cancel("non-existent"), undefined);

    // Cancel transitions pending -> cancelled and prevents subsequent respond.
    const pCancel = store.create({ question: "Cancel me", timeoutMs: 30_000 });
    const cancelled = store.cancel(pCancel.id);
    assert.equal(cancelled?.status, "cancelled");

    const afterCancel = store.respond(pCancel.id, "Answer");
    assert.equal(afterCancel.ok, false);
    if (!afterCancel.ok) {
      assert.equal(afterCancel.reason, "already-resolved");
      assert.equal(afterCancel.prompt?.status, "cancelled");
    }

    // Create 4 more resolved prompts + 1 pending prompt -> maxHistory=3 retains newest 3 resolved + pending.
    const resolvedIds: string[] = [pCancel.id];
    for (let i = 0; i < 4; i++) {
      const p = store.create({ question: `Q${i}`, timeoutMs: 30_000 });
      store.respond(p.id, `A${i}`);
      resolvedIds.push(p.id);
    }
    const stillPending = store.create({ question: "Still open", timeoutMs: 30_000 });

    const listed = store.list();
    assert.equal(listed.length, 4);
    assert.equal(listed[0]?.id, stillPending.id);
    assert.deepEqual(
      listed.slice(1).map((p) => p.id),
      resolvedIds.slice(-3).reverse(),
    );

    // dispose() clears timers and unblocks active waiters without hanging.
    const waiter = store.waitForResolution(stillPending.id);
    store.dispose();
    const afterDispose = await waiter;
    assert.equal(afterDispose?.id, stillPending.id);
    assert.equal(afterDispose?.status, "pending");
  } finally {
    store.dispose();
  }
});
