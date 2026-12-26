import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { fixWavHeader, probeAudioDurationMs } from "../audio/player.js";
import type {
  SynthesizeOptions,
  SynthesizeResult,
  TtsAdapter,
  TtsConfig,
  TtsWorkerStatus,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface PocketTtsAdapterOptions {
  /** Override executable for spawning the server (primarily for tests or custom wrappers). */
  spawnCommand?: string;
  /** Override argument list passed to `spawnCommand` (port placeholder `{port}` is expanded). */
  spawnArgs?: string[];
  /** Extra environment variables for the child process. */
  env?: NodeJS.ProcessEnv;
  /** Maximum time to wait for `/health` on cold start. Default: 90_000 ms. */
  startupTimeoutMs?: number;
  /** Health check poll interval. Default: 200 ms. */
  healthPollIntervalMs?: number;
  /** Grace period between SIGTERM and SIGKILL on unload. Default: 2000 ms. */
  shutdownGraceMs?: number;
  /** Timeout for individual `/tts` HTTP requests. Default: 60_000 ms. */
  requestTimeoutMs?: number;
}

/**
 * Read live resident set size (RSS) in bytes for a process (and its process group when
 * available) using `ps -o rss=`. Returns 0 if the process is no longer alive.
 */
export function readProcessRssBytes(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 0) return 0;

  // Prefer querying process group (`-g`) so wrapper launchers like `uvx` include child Python RSS.
  if (process.platform !== "win32") {
    try {
      const out = execFileSync("ps", ["-o", "rss=", "-g", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      });
      const sumKb = out
        .split(/\s+/)
        .map((s) => Number.parseInt(s, 10))
        .filter((n) => Number.isFinite(n) && n > 0)
        .reduce((acc, n) => acc + n, 0);
      if (sumKb > 0) return sumKb * 1024;
    } catch {
      // Fall back to single-PID query below.
    }
  }

  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1000,
    });
    const kb = Number.parseInt(out.trim(), 10);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0;
  } catch {
    return 0;
  }
}

async function resolveExecutable(cmd: string): Promise<string | null> {
  if (cmd.includes("/")) {
    try {
      await access(cmd, fsConstants.X_OK);
      return cmd;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await execFileAsync("which", [cmd], { timeout: 1500 });
    const found = stdout.trim().split(/\r?\n/)[0]?.trim();
    if (found) return found;
  } catch {
    // Fall through to standard user/Homebrew bin directories.
  }

  const home = homedir();
  const candidates = [
    join("/opt/homebrew/bin", cmd),
    join("/usr/local/bin", cmd),
    join(home, ".local/bin", cmd),
    join(home, ".cargo/bin", cmd),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class PocketTtsAdapter implements TtsAdapter {
  readonly name = "pocket-tts" as const;

  private readonly config: TtsConfig;
  private readonly opts: PocketTtsAdapterOptions;
  private readonly port: number;
  private readonly startupTimeoutMs: number;
  private readonly healthPollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly requestTimeoutMs: number;

  private child: ChildProcess | null = null;
  private warm = false;
  private lastUsedAt?: string;
  private idleTimer: NodeJS.Timeout | null = null;
  private startPromise: Promise<void> | null = null;
  private unloadPromise: Promise<void> | null = null;
  private recentLogs = "";

  constructor(config: TtsConfig, opts: PocketTtsAdapterOptions = {}) {
    this.config = config;
    this.opts = opts;
    this.port = config.pocketTtsPort ?? 47822;
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 90_000;
    this.healthPollIntervalMs = opts.healthPollIntervalMs ?? 200;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? 2_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
  }

  async isAvailable(): Promise<boolean> {
    const resolved = await this.resolveLaunchSpec();
    return resolved !== null;
  }

  async synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult> {
    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("Cannot synthesize empty text");
    }

    await this.ensureRunning(opts.signal);
    // Pause idle countdown while synthesis is in flight.
    this.clearIdleTimer();

    try {
      const requestedVoice = opts.voice?.trim() || this.config.defaultVoice?.trim() || undefined;
      let response = await this.requestTts(cleaned, requestedVoice, opts.signal);

      // If pocket-tts rejects an unrecognized voice_url with 400, retry with default voice.
      if (response.status === 400 && requestedVoice) {
        response = await this.requestTts(cleaned, undefined, opts.signal);
      }

      if (!response.ok) {
        const errBody = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(
          `pocket-tts /tts failed (${response.status} ${response.statusText})${errBody ? `: ${errBody}` : ""}`,
        );
      }

      const rawWav = Buffer.from(await response.arrayBuffer());
      // Repair placeholder RIFF/data sizes written by StreamingWAVWriter on unseekable streams.
      const fixedWav = fixWavHeader(rawWav);

      await mkdir(dirname(opts.outputPath), { recursive: true });
      await writeFile(opts.outputPath, fixedWav);

      this.lastUsedAt = new Date().toISOString();
      const durationMs = await probeAudioDurationMs(opts.outputPath);

      return {
        audioPath: opts.outputPath,
        durationMs,
        mimeType: "audio/wav",
        backend: this.name,
      };
    } finally {
      if (this.isChildAlive() && this.warm) {
        this.scheduleIdleUnload();
      }
    }
  }

  status(): TtsWorkerStatus {
    const alive = this.isChildAlive();
    const pid = alive ? this.child?.pid : undefined;
    const isWarm = Boolean(alive && this.warm && pid);
    const rssBytes = isWarm && pid ? readProcessRssBytes(pid) : 0;

    return {
      backend: this.name,
      warm: isWarm,
      ...(isWarm && pid ? { pid } : {}),
      rssBytes: isWarm ? rssBytes : 0,
      ...(this.lastUsedAt ? { lastUsedAt: this.lastUsedAt } : {}),
      idleTimeoutMs: this.config.idleTimeoutMs,
    };
  }

  async unload(): Promise<void> {
    if (this.unloadPromise) {
      return this.unloadPromise;
    }
    this.unloadPromise = this.performUnload().finally(() => {
      this.unloadPromise = null;
    });
    return this.unloadPromise;
  }

  private async performUnload(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;

    if (!child) {
      this.warm = false;
      return;
    }

    const pid = child.pid;
    if (child.exitCode !== null || !pid) {
      this.child = null;
      this.warm = false;
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(forceKillTimer);
        clearTimeout(hardCapTimer);
        resolve();
      };

      child.once("exit", done);
      child.once("close", done);

      this.signalProcessTree(child, "SIGTERM");

      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null) {
          this.signalProcessTree(child, "SIGKILL");
        }
      }, this.shutdownGraceMs);
      forceKillTimer.unref();

      const hardCapTimer = setTimeout(done, this.shutdownGraceMs + 1000);
      hardCapTimer.unref();
    });

    if (this.child === child) {
      this.child = null;
    }
    this.warm = false;
  }

  private signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall through to direct child.kill.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Ignore already exited errors.
    }
  }

  private isChildAlive(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  private async ensureRunning(signal?: AbortSignal): Promise<void> {
    if (this.unloadPromise) {
      await this.unloadPromise;
    }
    if (this.isChildAlive() && this.warm) {
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }

    this.startPromise = this.startServer(signal).finally(() => {
      this.startPromise = null;
    });
    await this.startPromise;
  }

  private async startServer(signal?: AbortSignal): Promise<void> {
    const spec = await this.resolveLaunchSpec();
    if (!spec) {
      throw new Error("pocket-tts is not installed (neither `pocket-tts` nor `uvx` found on PATH)");
    }

    this.recentLogs = "";
    const child = spawn(spec.command, spec.args, {
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: this.opts.env ? { ...process.env, ...this.opts.env } : process.env,
    });

    this.child = child;
    this.warm = false;

    const appendLogs = (chunk: Buffer) => {
      this.recentLogs = (this.recentLogs + chunk.toString("utf8")).slice(-4096);
    };
    child.stdout?.on("data", appendLogs);
    child.stderr?.on("data", appendLogs);

    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.warm = false;
        this.clearIdleTimer();
      }
    });

    const deadline = Date.now() + this.startupTimeoutMs;
    const healthUrl = `http://127.0.0.1:${this.port}/health`;

    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw signal.reason ?? new Error("pocket-tts startup aborted");
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const snippet = this.recentLogs.trim().slice(-600);
          throw new Error(
            `pocket-tts server exited during startup (code=${child.exitCode}, signal=${child.signalCode})${snippet ? `: ${snippet}` : ""}`,
          );
        }

        try {
          const res = await fetch(healthUrl, {
            signal: AbortSignal.timeout(1000),
          });
          if (res.ok) {
            this.warm = true;
            this.scheduleIdleUnload();
            return;
          }
        } catch {
          // Server not listening yet; keep polling.
        }

        await delay(this.healthPollIntervalMs, signal);
      }

      const snippet = this.recentLogs.trim().slice(-600);
      throw new Error(
        `Timed out waiting for pocket-tts /health after ${this.startupTimeoutMs}ms${snippet ? `: ${snippet}` : ""}`,
      );
    } catch (err) {
      await this.unload();
      throw err;
    }
  }

  private async requestTts(
    text: string,
    voice?: string,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const form = new FormData();
    form.set("text", text);
    if (voice) {
      form.set("voice_url", voice);
    }

    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    return fetch(`http://127.0.0.1:${this.port}/tts`, {
      method: "POST",
      body: form,
      signal,
    });
  }

  private scheduleIdleUnload(): void {
    this.clearIdleTimer();
    const idleMs = this.config.idleTimeoutMs;
    if (!Number.isFinite(idleMs) || idleMs <= 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      void this.unload();
    }, idleMs);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async resolveLaunchSpec(): Promise<{ command: string; args: string[] } | null> {
    if (this.opts.spawnCommand) {
      const args = (this.opts.spawnArgs ?? []).map((arg) =>
        arg.replaceAll("{port}", String(this.port)),
      );
      return { command: this.opts.spawnCommand, args };
    }

    if (this.config.pocketTtsBin?.trim()) {
      const bin = await resolveExecutable(this.config.pocketTtsBin.trim());
      if (bin) {
        return {
          command: bin,
          args: ["serve", "--host", "127.0.0.1", "--port", String(this.port)],
        };
      }
      return null;
    }

    const pocketBin = await resolveExecutable("pocket-tts");
    if (pocketBin) {
      return {
        command: pocketBin,
        args: ["serve", "--host", "127.0.0.1", "--port", String(this.port)],
      };
    }

    const uvxBin = await resolveExecutable("uvx");
    if (uvxBin) {
      // Pin tokenizers<1 because pocket-tts 4.0.1 calls Tokenizer.get_vocab_size()
      // which was removed in tokenizers 1.0+.
      return {
        command: uvxBin,
        args: [
          "--with",
          "tokenizers<1",
          "pocket-tts",
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(this.port),
        ],
      };
    }

    return null;
  }
}
