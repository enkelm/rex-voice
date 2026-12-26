import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ClipRecord, ClipStatus } from "../types.js";

export interface ClipListFilter {
  limit?: number;
  status?: ClipStatus | ClipStatus[];
  agent?: string;
  sessionId?: string;
}

interface PersistedClipStore {
  version: 1;
  clips: ClipRecord[];
  spokenTurns: Record<string, string>;
}

const MAX_SPOKEN_TURNS = 2000;

export class ClipStore {
  readonly dataDir: string;
  readonly clipsDir: string;
  readonly indexPath: string;

  private clips: ClipRecord[] = [];
  private spokenTurns: Record<string, string> = {};

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.clipsDir = join(dataDir, "clips");
    this.indexPath = join(dataDir, "clips.json");
    this.load();
  }

  ensureDirs(): void {
    mkdirSync(this.clipsDir, { recursive: true });
  }

  clipAudioPath(id: string, ext = "wav"): string {
    this.ensureDirs();
    return join(this.clipsDir, `${id}.${ext}`);
  }

  add(clip: ClipRecord): ClipRecord {
    const copy: ClipRecord = { ...clip };
    const existingIdx = this.clips.findIndex((c) => c.id === copy.id);
    if (existingIdx >= 0) {
      this.clips[existingIdx] = copy;
    } else {
      // Keep newest clips at the front of the list.
      this.clips.unshift(copy);
    }
    this.save();
    return { ...copy };
  }

  update(id: string, patch: Partial<ClipRecord>): ClipRecord | undefined {
    const idx = this.clips.findIndex((c) => c.id === id);
    if (idx < 0) return undefined;
    const current = this.clips[idx]!;
    const updated: ClipRecord = {
      ...current,
      ...patch,
      id: current.id,
    };
    this.clips[idx] = updated;
    this.save();
    return { ...updated };
  }

  get(id: string): ClipRecord | undefined {
    const clip = this.clips.find((c) => c.id === id);
    return clip ? { ...clip } : undefined;
  }

  list(filter: ClipListFilter = {}): ClipRecord[] {
    const statuses =
      filter.status === undefined
        ? undefined
        : Array.isArray(filter.status)
          ? new Set(filter.status)
          : new Set([filter.status]);

    const result: ClipRecord[] = [];
    for (const clip of this.clips) {
      if (statuses && !statuses.has(clip.status)) continue;
      if (filter.agent !== undefined && clip.agent !== filter.agent) continue;
      if (filter.sessionId !== undefined && clip.sessionId !== filter.sessionId) continue;
      result.push({ ...clip });
      if (filter.limit !== undefined && filter.limit >= 0 && result.length >= filter.limit) {
        break;
      }
    }
    return result;
  }

  latest(filter: Omit<ClipListFilter, "limit"> = {}): ClipRecord | undefined {
    return this.list({ ...filter, limit: 1 })[0];
  }

  markTurnSpoken(turnKey: string, clipId: string): void {
    if (!turnKey) return;
    this.spokenTurns[turnKey] = clipId;
    this.trimSpokenTurnsIfNeeded();
    this.save();
  }

  hasTurnSpoken(turnKey: string): boolean {
    if (!turnKey) return false;
    return Object.prototype.hasOwnProperty.call(this.spokenTurns, turnKey);
  }

  getTurnClipId(turnKey: string): string | undefined {
    if (!this.hasTurnSpoken(turnKey)) return undefined;
    return this.spokenTurns[turnKey];
  }

  prune(maxClips: number): ClipRecord[] {
    const limit = Math.max(0, Math.floor(maxClips));
    if (this.clips.length <= limit) return [];

    // Newest clips are at the front, so oldest clips are at the tail.
    const removed = this.clips.splice(limit);
    const removedIds = new Set(removed.map((c) => c.id));

    for (const clip of removed) {
      if (clip.audioPath) {
        try {
          rmSync(clip.audioPath, { force: true });
        } catch {
          // Best-effort cleanup of audio file on disk.
        }
      }
    }

    for (const [turnKey, clipId] of Object.entries(this.spokenTurns)) {
      if (removedIds.has(clipId)) {
        delete this.spokenTurns[turnKey];
      }
    }

    this.save();
    return removed.map((c) => ({ ...c }));
  }

  reload(): void {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.indexPath)) {
      this.clips = [];
      this.spokenTurns = {};
      return;
    }

    try {
      const raw = readFileSync(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedClipStore>;
      this.clips = Array.isArray(parsed.clips) ? parsed.clips.map((c) => ({ ...c })) : [];
      this.spokenTurns =
        parsed.spokenTurns && typeof parsed.spokenTurns === "object"
          ? { ...parsed.spokenTurns }
          : {};
    } catch {
      this.clips = [];
      this.spokenTurns = {};
    }
  }

  private trimSpokenTurnsIfNeeded(): void {
    const keys = Object.keys(this.spokenTurns);
    if (keys.length <= MAX_SPOKEN_TURNS) return;
    const excess = keys.length - MAX_SPOKEN_TURNS;
    for (let i = 0; i < excess; i += 1) {
      const key = keys[i];
      if (key !== undefined) {
        delete this.spokenTurns[key];
      }
    }
  }

  private save(): void {
    mkdirSync(this.dataDir, { recursive: true });
    const payload: PersistedClipStore = {
      version: 1,
      clips: this.clips,
      spokenTurns: this.spokenTurns,
    };
    const tmpPath = `${this.indexPath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmpPath, this.indexPath);
  }
}
