import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  DesktopPresenceAdapter,
  DesktopPresenceOptions,
  DesktopPresenceStatus,
} from "../types.js";
import { resolveNativePlayerBin } from "./player.js";

const execFileAsync = promisify(execFile);

export type PresenceCommandRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface DesktopPresenceProbeOptions {
  platform?: NodeJS.Platform;
  nativePlayerBin?: string;
  idleThresholdSec?: number;
  suppressDuringMicUse?: boolean;
  cacheTtlMs?: number;
  timeoutMs?: number;
  runner?: PresenceCommandRunner;
}

export interface RawDesktopSignals {
  screenLocked: boolean;
  onConsole: boolean;
  lidClosed?: boolean;
  onlineDisplays?: number;
  externalDisplays?: number;
  anyDisplayAwake?: boolean;
  idleSeconds?: number;
  micInUse?: boolean;
}

const DEFAULT_IDLE_THRESHOLD_SEC = 300;
const DEFAULT_CACHE_TTL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 1000;

export const UNSUPPORTED_PRESENCE: DesktopPresenceStatus = {
  available: false,
  active: false,
  screenLocked: false,
  onConsole: false,
  reason: "unsupported",
};

/**
 * Evaluate raw macOS display, clamshell, lock, mic-in-use, and HID idle signals into a single presence verdict.
 */
export function evaluateDesktopPresence(
  raw: RawDesktopSignals,
  opts?: number | DesktopPresenceOptions,
): DesktopPresenceStatus {
  const idleThresholdSec =
    typeof opts === "number"
      ? opts
      : (opts?.idleThresholdSec ?? DEFAULT_IDLE_THRESHOLD_SEC);
  const suppressDuringMicUse =
    typeof opts === "object" && opts !== null && opts.suppressDuringMicUse !== undefined
      ? opts.suppressDuringMicUse
      : true;

  const base = {
    available: true,
    screenLocked: raw.screenLocked,
    onConsole: raw.onConsole,
    ...(raw.lidClosed !== undefined ? { lidClosed: raw.lidClosed } : {}),
    ...(raw.onlineDisplays !== undefined ? { onlineDisplays: raw.onlineDisplays } : {}),
    ...(raw.externalDisplays !== undefined ? { externalDisplays: raw.externalDisplays } : {}),
    ...(raw.anyDisplayAwake !== undefined ? { anyDisplayAwake: raw.anyDisplayAwake } : {}),
    ...(raw.idleSeconds !== undefined ? { idleSeconds: raw.idleSeconds } : {}),
    ...(raw.micInUse !== undefined ? { micInUse: raw.micInUse } : {}),
  };

  if (raw.screenLocked) {
    return { ...base, active: false, reason: "screen-locked" };
  }
  if (!raw.onConsole) {
    return { ...base, active: false, reason: "off-console" };
  }
  if (raw.anyDisplayAwake === false) {
    return { ...base, active: false, reason: "display-asleep" };
  }
  if (raw.lidClosed === true && raw.externalDisplays === 0) {
    return { ...base, active: false, reason: "lid-closed" };
  }
  if (suppressDuringMicUse && raw.micInUse === true) {
    return { ...base, active: false, reason: "mic-in-use" };
  }
  if (raw.idleSeconds !== undefined && raw.idleSeconds >= idleThresholdSec) {
    return { ...base, active: false, reason: "idle" };
  }
  return { ...base, active: true, reason: "active" };
}

/**
 * Parse JSON output from `bin/rex-voice-play --presence`.
 */
export function parseNativePresenceJson(stdout: string): RawDesktopSignals | null {
  try {
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.screenLocked !== "boolean" || typeof parsed.onConsole !== "boolean") {
      return null;
    }
    return {
      screenLocked: parsed.screenLocked,
      onConsole: parsed.onConsole,
      ...(typeof parsed.lidClosed === "boolean" ? { lidClosed: parsed.lidClosed } : {}),
      ...(typeof parsed.onlineDisplays === "number" ? { onlineDisplays: parsed.onlineDisplays } : {}),
      ...(typeof parsed.externalDisplays === "number"
        ? { externalDisplays: parsed.externalDisplays }
        : {}),
      ...(typeof parsed.anyDisplayAwake === "boolean"
        ? { anyDisplayAwake: parsed.anyDisplayAwake }
        : {}),
      ...(typeof parsed.idleSeconds === "number" && Number.isFinite(parsed.idleSeconds)
        ? { idleSeconds: Math.floor(parsed.idleSeconds) }
        : {}),
      ...(typeof parsed.micInUse === "boolean" ? { micInUse: parsed.micInUse } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Parse `ioreg -n Root -d1` output for `IOConsoleUsers` lock and on-console state.
 */
export function parseConsoleUsersPresence(stdout: string): {
  recognized: boolean;
  screenLocked: boolean;
  onConsole: boolean;
} {
  if (!stdout.includes("IOConsoleUsers")) {
    return { recognized: false, screenLocked: false, onConsole: false };
  }

  const lockedMatch = stdout.match(/"CGSSessionScreenIsLocked"\s*=\s*(Yes|No|true|false|1|0)/i);
  const screenLocked = lockedMatch?.[1]
    ? /^(yes|true|1)$/i.test(lockedMatch[1])
    : false;

  const consoleMatch = stdout.match(/"kCGSSessionOnConsoleKey"\s*=\s*(Yes|No|true|false|1|0)/i);
  const onConsole = consoleMatch?.[1]
    ? /^(yes|true|1)$/i.test(consoleMatch[1])
    : false;

  const loginDoneMatch = stdout.match(/"kCGSessionLoginDoneKey"\s*=\s*(Yes|No|true|false|1|0)/i);
  const loginDone = loginDoneMatch?.[1]
    ? /^(yes|true|1)$/i.test(loginDoneMatch[1])
    : true;

  return {
    recognized: true,
    screenLocked,
    onConsole: onConsole && loginDone,
  };
}

/**
 * Parse `ioreg -c IOHIDSystem -r -d 4` output for `HIDIdleTime` (nanoseconds -> seconds).
 */
export function parseHidIdleSeconds(stdout: string): number | undefined {
  const match = stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match?.[1]) return undefined;
  const ns = Number(match[1]);
  if (!Number.isFinite(ns) || ns < 0) return undefined;
  return Math.floor(ns / 1_000_000_000);
}

async function defaultRunner(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
  });
  return { stdout, stderr };
}

export class DesktopPresenceProbe implements DesktopPresenceAdapter {
  private readonly platform: NodeJS.Platform;
  private readonly nativePlayerBin?: string;
  private idleThresholdSec: number;
  private suppressDuringMicUse: boolean;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly runner: PresenceCommandRunner;
  private readonly customRunner: boolean;

  private cached?: { status: DesktopPresenceStatus; at: number };

  constructor(opts: DesktopPresenceProbeOptions = {}) {
    this.platform = opts.platform ?? process.platform;
    this.nativePlayerBin = opts.nativePlayerBin;
    this.idleThresholdSec = opts.idleThresholdSec ?? DEFAULT_IDLE_THRESHOLD_SEC;
    this.suppressDuringMicUse = opts.suppressDuringMicUse ?? true;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.customRunner = Boolean(opts.runner);
    this.runner = opts.runner ?? defaultRunner;
  }

  setIdleThresholdSec(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) {
      this.idleThresholdSec = seconds;
      this.cached = undefined;
    }
  }

  setSuppressDuringMicUse(enabled: boolean): void {
    this.suppressDuringMicUse = enabled;
    this.cached = undefined;
  }

  async getStatus(override?: number | DesktopPresenceOptions): Promise<DesktopPresenceStatus> {
    if (this.platform !== "darwin") {
      return { ...UNSUPPORTED_PRESENCE };
    }

    let thresholdSec = this.idleThresholdSec;
    let suppressDuringMicUse = this.suppressDuringMicUse;
    if (typeof override === "number") {
      if (override > 0) thresholdSec = override;
    } else if (override) {
      if (override.idleThresholdSec && override.idleThresholdSec > 0) {
        thresholdSec = override.idleThresholdSec;
      }
      if (override.suppressDuringMicUse !== undefined) {
        suppressDuringMicUse = override.suppressDuringMicUse;
      }
    }

    const evalOpts: DesktopPresenceOptions = {
      idleThresholdSec: thresholdSec,
      suppressDuringMicUse,
    };

    if (
      this.cached &&
      override === undefined &&
      Date.now() - this.cached.at < this.cacheTtlMs
    ) {
      return { ...this.cached.status };
    }

    // Prefer the compiled native macOS helper (`bin/rex-voice-play --presence`) which inspects
    // CGSession lock, IOKit clamshell lid state, CoreGraphics online/asleep displays,
    // CoreAudio input device activity, and HID idle.
    const nativeBin = this.customRunner
      ? this.nativePlayerBin
      : resolveNativePlayerBin(this.nativePlayerBin);
    if (nativeBin) {
      try {
        const { stdout } = await this.runner(nativeBin, ["--presence"], this.timeoutMs);
        const raw = parseNativePresenceJson(stdout);
        if (raw) {
          const status = evaluateDesktopPresence(raw, evalOpts);
          if (override === undefined) {
            this.cached = { status, at: Date.now() };
          }
          return { ...status };
        }
      } catch {
        // Fall through to ioreg probe below.
      }
    }

    try {
      const [rootRes, hidRes] = await Promise.all([
        this.runner("/usr/sbin/ioreg", ["-n", "Root", "-d1"], this.timeoutMs),
        this.runner("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "4"], this.timeoutMs).catch(
          () => ({ stdout: "", stderr: "" }),
        ),
      ]);

      const consoleState = parseConsoleUsersPresence(rootRes.stdout);
      if (!consoleState.recognized) {
        return { ...UNSUPPORTED_PRESENCE };
      }

      const idleSeconds = parseHidIdleSeconds(hidRes.stdout);
      const status = evaluateDesktopPresence(
        {
          screenLocked: consoleState.screenLocked,
          onConsole: consoleState.onConsole,
          idleSeconds,
        },
        evalOpts,
      );

      if (override === undefined) {
        this.cached = { status, at: Date.now() };
      }
      return { ...status };
    } catch {
      return { ...UNSUPPORTED_PRESENCE };
    }
  }
}
