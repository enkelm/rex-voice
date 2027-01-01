import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RexProbeAdapter, RexSpeakerStatus } from "../types.js";

const execFileAsync = promisify(execFile);

export type CommandRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface RexProbeOptions {
  rexBin?: string;
  timeoutMs?: number;
  runner?: CommandRunner;
}

const DEFAULT_UNAVAILABLE_STATUS: RexSpeakerStatus = {
  available: false,
  ready: false,
  streaming: false,
  playing: false,
};

function isTruthyFlag(value?: string): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

function parseYesNo(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "yes" || normalized === "true" || normalized === "1";
}

function isNoneValue(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "none" ||
    normalized === "-" ||
    normalized === "no" ||
    normalized === "false"
  );
}

/**
 * Parse `rex speaker status` output (both column-aligned `key   value` and `key: value` formats).
 */
export function parseRexSpeakerStatus(stdout: string): RexSpeakerStatus {
  let recognized = false;
  let ready = false;
  let device: string | undefined;
  let playing = false;
  let streaming = false;
  let clientId: string | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const match = line.match(/^([a-zA-Z0-9_-]+)\s*(?::\s*|\s+)(.*)$/);
    if (!match?.[1] || match[2] === undefined) continue;

    const key = match[1].toLowerCase();
    const value = match[2].trim();

    switch (key) {
      case "backend":
        recognized = true;
        break;
      case "ready":
        recognized = true;
        ready = parseYesNo(value);
        break;
      case "device":
        recognized = true;
        if (!isNoneValue(value)) {
          device = value;
        }
        break;
      case "playing":
        recognized = true;
        playing = parseYesNo(value);
        break;
      case "streaming":
        recognized = true;
        streaming = parseYesNo(value);
        break;
      case "source":
      case "owner":
      case "client":
      case "client_id":
      case "clientid":
        recognized = true;
        if (!isNoneValue(value)) {
          const streamMatch = value.match(/^(.*?)\s*\(\s*streaming\s*:\s*([a-zA-Z0-9]+)\s*\)\s*$/i);
          if (streamMatch) {
            const rawClient = streamMatch[1]?.trim() ?? "";
            if (rawClient && !isNoneValue(rawClient)) {
              clientId = rawClient;
            }
            streaming = parseYesNo(streamMatch[2] ?? "");
          } else {
            streaming = true;
            clientId = value;
          }
        }
        break;
      default:
        break;
    }
  }

  if (!recognized) {
    return { ...DEFAULT_UNAVAILABLE_STATUS };
  }

  return {
    available: true,
    ready,
    ...(device ? { device } : {}),
    streaming,
    ...(clientId ? { clientId } : {}),
    playing,
  };
}

const SAFE_WORKER_ID_RE = /^[a-zA-Z0-9_-]+$/;

function isTakenOverRexAgent(runId: string, env: NodeJS.ProcessEnv): boolean {
  if (!SAFE_WORKER_ID_RE.test(runId)) {
    return false;
  }
  const explicitStateDir = env.REX_AGENTS_STATE_DIR?.trim();
  const xdgStateHome = env.XDG_STATE_HOME?.trim();
  const home = env.HOME?.trim() || homedir();
  const stateDir = explicitStateDir
    ? explicitStateDir
    : xdgStateHome
      ? join(xdgStateHome, "rex-agents")
      : join(home, ".local", "state", "rex-agents");
  return existsSync(join(stateDir, "workers", runId, "taken_over"));
}

/**
 * Detect background `rex-agents` worker panes so ephemeral delegated workers stay quiet by default.
 * Persistent `rex-agents` sessions (`REX_AGENT_LIFECYCLE=persistent`) and panes claimed via
 * `rex-agents takeover` are treated as interactive user sessions and allowed to speak.
 * Set `REX_VOICE_ALLOW_WORKER=1` to override and allow worker speech.
 */
export function isWorkerPane(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isTruthyFlag(env.REX_VOICE_ALLOW_WORKER)) {
    return false;
  }

  if (
    isTruthyFlag(env.REX_AGENT_WORKER) ||
    isTruthyFlag(env.REX_AGENTS_WORKER) ||
    isTruthyFlag(env.REX_WORKER) ||
    Boolean(env.REX_WORKER_ID?.trim())
  ) {
    return true;
  }

  const role = env.REX_AGENT_ROLE?.trim().toLowerCase();
  if (role === "worker") {
    return true;
  }

  const lifecycle = env.REX_AGENT_LIFECYCLE?.trim().toLowerCase();
  if (lifecycle === "persistent") {
    return false;
  }

  const runId = env.REX_AGENT_RUN_ID?.trim();
  if (runId && isTakenOverRexAgent(runId, env)) {
    return false;
  }

  if (lifecycle === "worker" || lifecycle === "ephemeral") {
    return true;
  }

  if (isTruthyFlag(runId)) {
    return true;
  }

  return false;
}

/**
 * Build a Rex session deep link (`rex://session/<id>`), stripping any `session:` prefix
 * emitted by `rex whoami` / Rex environment variables.
 */
export function buildSessionDeepLink(sessionId?: string, _blockId?: string): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replace(/^session:/i, "").trim();
  if (!normalized) return undefined;
  return `rex://session/${encodeURIComponent(normalized)}`;
}

async function defaultRunner(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  // Never inherit a stale pane/session from whichever transient shell spawned the daemon.
  delete cleanEnv.REX_BLOCK;
  delete cleanEnv.REX_SESSION;
  delete cleanEnv.REX_WINDOW;
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    env: cleanEnv,
  });
  return { stdout, stderr };
}

function parseSessionIds(stdout: string): string[] {
  try {
    const parsed = JSON.parse(stdout) as { sessions?: Array<{ session_id?: unknown }> };
    if (!Array.isArray(parsed.sessions)) return [];
    return parsed.sessions
      .map((s) => (typeof s?.session_id === "string" ? s.session_id.trim() : ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function resolveRexBin(configured?: string): string {
  if (configured?.trim()) {
    return configured.trim();
  }
  const envBin = process.env.REX_BIN?.trim();
  if (envBin && existsSync(envBin)) {
    return envBin;
  }

  const pathDirs = (process.env.PATH ?? "").split(":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "rex");
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const knownPaths = [
    join(
      homedir(),
      "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
    ),
    "/Applications/Rex.app/Contents/MacOS/rex",
    "/opt/homebrew/bin/rex",
    "/usr/local/bin/rex",
  ];
  for (const candidate of knownPaths) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return "rex";
}

export class RexProbe implements RexProbeAdapter {
  private readonly rexBin: string;
  private readonly timeoutMs: number;
  private readonly runner: CommandRunner;

  constructor(opts: RexProbeOptions = {}) {
    this.rexBin = resolveRexBin(opts.rexBin);
    this.timeoutMs = opts.timeoutMs ?? 1500;
    this.runner = opts.runner ?? defaultRunner;
  }

  async getSpeakerStatus(): Promise<RexSpeakerStatus> {
    let sessionIds: string[] = [];
    try {
      const { stdout } = await this.runner(
        this.rexBin,
        ["api", "call", "session.list", "--color", "never", "--autostart=false"],
        this.timeoutMs,
      );
      sessionIds = parseSessionIds(stdout);
    } catch {
      sessionIds = [];
    }

    if (sessionIds.length > 0) {
      const results = await Promise.all(
        sessionIds.map(async (sessionId) => {
          try {
            const { stdout } = await this.runner(
              this.rexBin,
              ["speaker", "status", "-s", sessionId, "--color", "never", "--autostart=false"],
              this.timeoutMs,
            );
            return parseRexSpeakerStatus(stdout);
          } catch {
            return { ...DEFAULT_UNAVAILABLE_STATUS };
          }
        }),
      );

      const streaming = results.find((r) => r.available && r.streaming);
      if (streaming) return streaming;

      const ready = results.find((r) => r.available && r.ready);
      if (ready) return ready;

      const available = results.find((r) => r.available);
      if (available) return available;
    }

    try {
      const { stdout } = await this.runner(
        this.rexBin,
        ["speaker", "status", "--color", "never", "--autostart=false"],
        this.timeoutMs,
      );
      return parseRexSpeakerStatus(stdout);
    } catch {
      return { ...DEFAULT_UNAVAILABLE_STATUS };
    }
  }

  isWorkerPane(env: NodeJS.ProcessEnv = process.env): boolean {
    return isWorkerPane(env);
  }

  buildSessionDeepLink(sessionId?: string, blockId?: string): string | undefined {
    return buildSessionDeepLink(sessionId, blockId);
  }
}
