import { randomBytes } from "node:crypto";
import type { PromptRecord, PromptStatus } from "../types.js";

export interface CreatePromptInput {
  question: string;
  choices?: string[];
  timeoutMs?: number;
  agent?: string;
  sessionId?: string;
  blockId?: string;
  cwd?: string;
  clipId?: string;
}

export interface PromptListFilter {
  status?: PromptStatus;
  limit?: number;
}

export type PromptRespondResult =
  | { ok: true; prompt: PromptRecord }
  | { ok: false; reason: "not-found" | "already-resolved"; prompt?: PromptRecord };

export type PromptChangeKind = "created" | "updated" | "resolved";

export interface PromptStoreOptions {
  /** Default expiry timeout when not supplied per prompt. Default: 120_000 ms. */
  defaultTimeoutMs?: number;
  /** Minimum allowed expiry timeout. Default: 10 ms. */
  minTimeoutMs?: number;
  /** Maximum allowed expiry timeout. Default: 3_600_000 ms (1 hour). */
  maxTimeoutMs?: number;
  /** Maximum number of resolved prompts retained in memory. Default: 200. */
  maxHistory?: number;
  /** Optional listener invoked on prompt creation, clip attachment, or resolution. */
  onChange?: (prompt: PromptRecord, kind: PromptChangeKind) => void;
}

interface PromptWaiter {
  resolve: (prompt: PromptRecord | undefined) => void;
  timer?: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MIN_TIMEOUT_MS = 10;
const DEFAULT_MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_MAX_HISTORY = 200;

function clonePrompt(record: PromptRecord): PromptRecord {
  return {
    ...record,
    ...(record.choices ? { choices: [...record.choices] } : {}),
  };
}

export class PromptStore {
  private readonly defaultTimeoutMs: number;
  private readonly minTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly maxHistory: number;
  private readonly onChange?: (prompt: PromptRecord, kind: PromptChangeKind) => void;

  private readonly prompts = new Map<string, PromptRecord>();
  private readonly expiryTimers = new Map<string, NodeJS.Timeout>();
  private readonly waiters = new Map<string, Set<PromptWaiter>>();

  constructor(opts: PromptStoreOptions = {}) {
    this.minTimeoutMs = Math.max(1, opts.minTimeoutMs ?? DEFAULT_MIN_TIMEOUT_MS);
    this.maxTimeoutMs = Math.max(this.minTimeoutMs, opts.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS);
    this.defaultTimeoutMs = this.clampTimeout(opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxHistory = Math.max(0, opts.maxHistory ?? DEFAULT_MAX_HISTORY);
    this.onChange = opts.onChange;
  }

  create(input: CreatePromptInput): PromptRecord {
    const question = input.question.trim();
    if (!question) {
      throw new Error("Prompt question must not be empty");
    }

    const timeoutMs =
      input.timeoutMs !== undefined && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? this.clampTimeout(input.timeoutMs)
        : this.defaultTimeoutMs;

    const now = Date.now();
    const id = `prompt-${randomBytes(8).toString("hex")}`;
    const choices = input.choices
      ?.map((c) => c.trim())
      .filter((c) => c.length > 0);

    const record: PromptRecord = {
      id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + timeoutMs).toISOString(),
      question,
      ...(choices && choices.length > 0 ? { choices } : {}),
      agent: input.agent?.trim() || "rex-voice",
      ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
      ...(input.blockId?.trim() ? { blockId: input.blockId.trim() } : {}),
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      ...(input.clipId?.trim() ? { clipId: input.clipId.trim() } : {}),
      status: "pending",
    };

    this.prompts.set(id, record);
    this.scheduleExpiry(id, timeoutMs);
    this.pruneResolved();

    const snapshot = clonePrompt(record);
    this.emitChange(snapshot, "created");
    return snapshot;
  }

  attachClip(id: string, clipId: string): PromptRecord | undefined {
    const record = this.prompts.get(id);
    if (!record) return undefined;
    record.clipId = clipId;
    const snapshot = clonePrompt(record);
    this.emitChange(snapshot, "updated");
    return snapshot;
  }

  get(id: string): PromptRecord | undefined {
    const record = this.prompts.get(id);
    return record ? clonePrompt(record) : undefined;
  }

  list(filter: PromptListFilter = {}): PromptRecord[] {
    this.pruneResolved();

    // Reverse Map insertion order so newest prompts appear first.
    let items = Array.from(this.prompts.values()).reverse();
    if (filter.status) {
      items = items.filter((item) => item.status === filter.status);
    }
    if (filter.limit !== undefined && filter.limit >= 0) {
      items = items.slice(0, filter.limit);
    }
    return items.map(clonePrompt);
  }

  respond(id: string, answer: string, answeredBy?: string): PromptRespondResult {
    const record = this.prompts.get(id);
    if (!record) {
      return { ok: false, reason: "not-found" };
    }
    if (record.status !== "pending") {
      return { ok: false, reason: "already-resolved", prompt: clonePrompt(record) };
    }

    this.clearExpiryTimer(id);
    record.status = "answered";
    record.answer = answer.trim();
    record.answeredAt = new Date().toISOString();
    if (answeredBy?.trim()) {
      record.answeredBy = answeredBy.trim();
    }

    this.resolveWaiters(id, record);
    this.pruneResolved();

    const snapshot = clonePrompt(record);
    this.emitChange(snapshot, "resolved");
    return { ok: true, prompt: snapshot };
  }

  cancel(id: string): PromptRecord | undefined {
    const record = this.prompts.get(id);
    if (!record) return undefined;
    if (record.status !== "pending") {
      return clonePrompt(record);
    }

    this.clearExpiryTimer(id);
    record.status = "cancelled";

    this.resolveWaiters(id, record);
    this.pruneResolved();

    const snapshot = clonePrompt(record);
    this.emitChange(snapshot, "resolved");
    return snapshot;
  }

  waitForResolution(id: string, timeoutMs?: number): Promise<PromptRecord | undefined> {
    const record = this.prompts.get(id);
    if (!record) {
      return Promise.resolve(undefined);
    }
    if (record.status !== "pending") {
      return Promise.resolve(clonePrompt(record));
    }
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs <= 0) {
      return Promise.resolve(clonePrompt(record));
    }

    return new Promise<PromptRecord | undefined>((resolve) => {
      const waiter: PromptWaiter = { resolve };
      let set = this.waiters.get(id);
      if (!set) {
        set = new Set();
        this.waiters.set(id, set);
      }
      set.add(waiter);
      // Keep the event loop alive while a caller is actively awaiting expiry.
      this.expiryTimers.get(id)?.ref();

      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const currentSet = this.waiters.get(id);
          if (currentSet) {
            currentSet.delete(waiter);
            if (currentSet.size === 0) {
              this.waiters.delete(id);
              this.expiryTimers.get(id)?.unref();
            }
          }
          const latest = this.prompts.get(id);
          resolve(latest ? clonePrompt(latest) : undefined);
        }, timeoutMs);
      }
    });
  }

  pendingCount(): number {
    let count = 0;
    for (const record of this.prompts.values()) {
      if (record.status === "pending") {
        count += 1;
      }
    }
    return count;
  }

  dispose(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();

    for (const [id, set] of this.waiters.entries()) {
      const record = this.prompts.get(id);
      for (const waiter of set) {
        if (waiter.timer) {
          clearTimeout(waiter.timer);
        }
        waiter.resolve(record ? clonePrompt(record) : undefined);
      }
    }
    this.waiters.clear();
  }

  private clampTimeout(ms: number): number {
    return Math.min(this.maxTimeoutMs, Math.max(this.minTimeoutMs, Math.floor(ms)));
  }

  private scheduleExpiry(id: string, timeoutMs: number): void {
    this.clearExpiryTimer(id);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(id);
      const record = this.prompts.get(id);
      if (!record || record.status !== "pending") return;

      record.status = "timed_out";
      this.resolveWaiters(id, record);
      this.pruneResolved();
      this.emitChange(clonePrompt(record), "resolved");
    }, timeoutMs);
    timer.unref();
    this.expiryTimers.set(id, timer);
  }

  private clearExpiryTimer(id: string): void {
    const timer = this.expiryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(id);
    }
  }

  private resolveWaiters(id: string, record: PromptRecord): void {
    const set = this.waiters.get(id);
    if (!set) return;
    this.waiters.delete(id);

    for (const waiter of set) {
      if (waiter.timer) {
        clearTimeout(waiter.timer);
      }
      waiter.resolve(clonePrompt(record));
    }
  }

  private pruneResolved(): void {
    let resolvedCount = 0;
    for (const record of this.prompts.values()) {
      if (record.status !== "pending") {
        resolvedCount += 1;
      }
    }
    if (resolvedCount <= this.maxHistory) return;

    let excess = resolvedCount - this.maxHistory;
    for (const [id, record] of this.prompts.entries()) {
      if (excess <= 0) break;
      if (record.status !== "pending") {
        this.prompts.delete(id);
        excess -= 1;
      }
    }
  }

  private emitChange(prompt: PromptRecord, kind: PromptChangeKind): void {
    if (!this.onChange) return;
    try {
      this.onChange(prompt, kind);
    } catch {
      // Never allow an observer failure to break prompt state transitions.
    }
  }
}
