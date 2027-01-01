import { execFile, spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import { readProcessRssBytes } from "../tts/pocket-tts.js";
import type {
  SttAdapter,
  SttConfig,
  SttWorkerStatus,
  TranscribeOptions,
  TranscribeResult,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface LocalWhisperSttAdapterOptions {
  /** Override executable for spawning a long-lived local STT server (e.g. whisper-server or test worker). */
  spawnCommand?: string;
  /** Override argument list passed to `spawnCommand` (`{port}` and `{model}` placeholders are expanded). */
  spawnArgs?: string[];
  /** Override executable for one-shot CLI transcription (e.g. whisper-cli, mlx_whisper, or test script). */
  cliCommand?: string;
  /** Override argument list passed to `cliCommand` (`{file}`, `{dir}`, `{model}`, `{language}`, `{prompt}` expanded). */
  cliArgs?: string[];
  /** Extra environment variables for child processes. */
  env?: NodeJS.ProcessEnv;
  /** Maximum time to wait for server health on cold start. Default: 90_000 ms. */
  startupTimeoutMs?: number;
  /** Health check poll interval. Default: 200 ms. */
  healthPollIntervalMs?: number;
  /** Grace period between SIGTERM and SIGKILL on unload. Default: 2_000 ms. */
  shutdownGraceMs?: number;
  /** Timeout for individual HTTP inference or CLI transcription calls. Default: 120_000 ms. */
  requestTimeoutMs?: number;
}

type LocalLaunchSpec =
  | {
      mode: "server";
      command: string;
      args: string[];
    }
  | {
      mode: "cli";
      kind: "whisper-cli" | "mlx_whisper" | "custom";
      command: string;
      args?: string[];
    };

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

function defaultFilenameForMime(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base.includes("mpeg") || base.includes("mp3")) return "audio.mp3";
  if (base.includes("mp4") || base.includes("m4a")) return "audio.m4a";
  if (base.includes("webm")) return "audio.webm";
  if (base.includes("ogg") || base.includes("opus")) return "audio.ogg";
  if (base.includes("flac")) return "audio.flac";
  return "audio.wav";
}

function parseTranscriptPayload(
  rawText: string,
  contentType: string | null,
  fallbackLanguage?: string,
): { text: string; language?: string; durationMs?: number } {
  const looksJson =
    contentType?.toLowerCase().includes("json") || rawText.trimStart().startsWith("{");

  if (looksJson) {
    try {
      const parsed = JSON.parse(rawText) as {
        text?: unknown;
        language?: unknown;
        duration?: unknown;
        durationMs?: unknown;
        duration_ms?: unknown;
      };
      if (parsed && typeof parsed === "object" && "text" in parsed) {
        const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
        const language =
          typeof parsed.language === "string" && parsed.language.trim()
            ? parsed.language.trim()
            : fallbackLanguage;
        let durationMs: number | undefined;
        if (typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs)) {
          durationMs = Math.round(parsed.durationMs);
        } else if (typeof parsed.duration_ms === "number" && Number.isFinite(parsed.duration_ms)) {
          durationMs = Math.round(parsed.duration_ms);
        } else if (typeof parsed.duration === "number" && Number.isFinite(parsed.duration)) {
          durationMs = Math.round(parsed.duration * 1000);
        }
        return {
          text,
          ...(language ? { language } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      }
    } catch {
      // Fall through to plain-text parsing below.
    }
  }

  return {
    text: rawText.trim(),
    ...(fallbackLanguage ? { language: fallbackLanguage } : {}),
  };
}

export class LocalWhisperSttAdapter implements SttAdapter {
  readonly name = "local-whisper" as const;

  private readonly config: SttConfig;
  private readonly opts: LocalWhisperSttAdapterOptions;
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
  private activeInferencePath: "/inference" | "/v1/audio/transcriptions" = "/inference";

  constructor(config: SttConfig, opts: LocalWhisperSttAdapterOptions = {}) {
    this.config = config;
    this.opts = opts;
    this.port = config.localPort ?? 47824;
    this.startupTimeoutMs = opts.startupTimeoutMs ?? 90_000;
    this.healthPollIntervalMs = opts.healthPollIntervalMs ?? 200;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? 2_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 120_000;
  }

  async isAvailable(): Promise<boolean> {
    const spec = await this.resolveLaunchSpec();
    return spec !== null;
  }

  async transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
    if (audio.length === 0) {
      throw new Error("Cannot transcribe empty audio buffer");
    }

    const spec = await this.resolveLaunchSpec();
    if (!spec) {
      throw new Error(
        "Local whisper STT is not installed (neither `whisper-server`, `whisper-cli`, nor `mlx_whisper` found)",
      );
    }

    if (spec.mode === "cli") {
      return this.transcribeViaCli(spec, audio, opts);
    }

    return this.transcribeViaServer(spec, audio, opts);
  }

  status(): SttWorkerStatus {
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

  private async transcribeViaServer(
    spec: Extract<LocalLaunchSpec, { mode: "server" }>,
    audio: Buffer,
    opts: TranscribeOptions,
  ): Promise<TranscribeResult> {
    await this.ensureServerRunning(spec, opts.signal);
    this.clearIdleTimer();

    try {
      const mimeType = opts.mimeType?.trim() || "audio/wav";
      const filename = opts.filename?.trim() || defaultFilenameForMime(mimeType);
      const language = opts.language?.trim() || this.config.language?.trim() || undefined;

      let response = await this.postAudio(
        this.activeInferencePath,
        audio,
        mimeType,
        filename,
        language,
        opts.prompt,
        opts.signal,
      );

      if (response.status === 404) {
        const alternatePath =
          this.activeInferencePath === "/inference"
            ? "/v1/audio/transcriptions"
            : "/inference";
        const retry = await this.postAudio(
          alternatePath,
          audio,
          mimeType,
          filename,
          language,
          opts.prompt,
          opts.signal,
        );
        if (retry.ok || retry.status !== 404) {
          this.activeInferencePath = alternatePath;
          response = retry;
        }
      }

      if (!response.ok) {
        const errBody = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(
          `local-whisper ${this.activeInferencePath} failed (${response.status} ${response.statusText})${errBody ? `: ${errBody}` : ""}`,
        );
      }

      const rawText = await response.text();
      const parsed = parseTranscriptPayload(rawText, response.headers.get("content-type"), language);
      this.lastUsedAt = new Date().toISOString();

      return {
        text: parsed.text,
        ...(parsed.language ? { language: parsed.language } : {}),
        ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
        backend: this.name,
      };
    } finally {
      if (this.isChildAlive() && this.warm) {
        this.scheduleIdleUnload();
      }
    }
  }

  private async postAudio(
    path: "/inference" | "/v1/audio/transcriptions",
    audio: Buffer,
    mimeType: string,
    filename: string,
    language?: string,
    prompt?: string,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(audio)], { type: mimeType });
    form.set("file", blob, filename);
    form.set("response_format", "json");
    if (this.config.localModel?.trim()) {
      form.set("model", this.config.localModel.trim());
    }
    if (language) {
      form.set("language", language);
    }
    if (prompt?.trim()) {
      form.set("prompt", prompt.trim());
    }

    const timeoutSignal = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    return fetch(`http://127.0.0.1:${this.port}${path}`, {
      method: "POST",
      body: form,
      signal,
    });
  }

  private async transcribeViaCli(
    spec: Extract<LocalLaunchSpec, { mode: "cli" }>,
    audio: Buffer,
    opts: TranscribeOptions,
  ): Promise<TranscribeResult> {
    const mimeType = opts.mimeType?.trim() || "audio/wav";
    const filename = basename(opts.filename?.trim() || defaultFilenameForMime(mimeType));
    const language = opts.language?.trim() || this.config.language?.trim() || undefined;
    const model = this.config.localModel?.trim() || undefined;
    const prompt = opts.prompt?.trim() || undefined;

    const tempDir = await mkdtemp(join(tmpdir(), "rex-voice-stt-"));
    const inputPath = join(tempDir, filename);

    try {
      await writeFile(inputPath, audio);

      let args: string[];
      if (spec.kind === "custom") {
        const templateArgs = spec.args && spec.args.length > 0 ? spec.args : ["{file}"];
        args = templateArgs.map((arg) =>
          arg
            .replaceAll("{file}", inputPath)
            .replaceAll("{dir}", tempDir)
            .replaceAll("{model}", model ?? "")
            .replaceAll("{language}", language ?? "")
            .replaceAll("{prompt}", prompt ?? ""),
        );
      } else if (spec.kind === "mlx_whisper") {
        args = [inputPath, "--output-format", "txt", "--output-dir", tempDir];
        if (model) {
          args.push("--model", model);
        }
        if (language) {
          args.push("--language", language);
        }
      } else {
        args = ["-f", inputPath, "--no-timestamps"];
        if (model) {
          args.push("-m", model);
        }
        if (language) {
          args.push("-l", language);
        }
        if (prompt) {
          args.push("--prompt", prompt);
        }
      }

      const { stdout } = await execFileAsync(spec.command, args, {
        timeout: this.requestTimeoutMs,
        signal: opts.signal,
        env: this.opts.env ? { ...process.env, ...this.opts.env } : process.env,
        maxBuffer: 10 * 1024 * 1024,
      });

      let rawOutput = stdout;
      if (spec.kind === "mlx_whisper") {
        const stem = basename(filename, extname(filename));
        const txtPath = join(tempDir, `${stem}.txt`);
        try {
          rawOutput = await readFile(txtPath, "utf8");
        } catch {
          // Fall back to stdout if mlx_whisper wrote directly there.
        }
      }

      const parsed = parseTranscriptPayload(rawOutput, null, language);
      this.lastUsedAt = new Date().toISOString();

      return {
        text: parsed.text,
        ...(parsed.language ? { language: parsed.language } : {}),
        ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
        backend: this.name,
      };
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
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

  private async ensureServerRunning(
    spec: Extract<LocalLaunchSpec, { mode: "server" }>,
    signal?: AbortSignal,
  ): Promise<void> {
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

    this.startPromise = this.startServer(spec, signal).finally(() => {
      this.startPromise = null;
    });
    await this.startPromise;
  }

  private async startServer(
    spec: Extract<LocalLaunchSpec, { mode: "server" }>,
    signal?: AbortSignal,
  ): Promise<void> {
    this.recentLogs = "";
    this.activeInferencePath = "/inference";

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
    const baseUrl = `http://127.0.0.1:${this.port}`;

    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw signal.reason ?? new Error("local-whisper startup aborted");
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const snippet = this.recentLogs.trim().slice(-600);
          throw new Error(
            `local-whisper server exited during startup (code=${child.exitCode}, signal=${child.signalCode})${snippet ? `: ${snippet}` : ""}`,
          );
        }

        if (await this.probeServerHealthy(baseUrl)) {
          this.warm = true;
          this.scheduleIdleUnload();
          return;
        }

        await delay(this.healthPollIntervalMs, signal);
      }

      const snippet = this.recentLogs.trim().slice(-600);
      throw new Error(
        `Timed out waiting for local-whisper server health after ${this.startupTimeoutMs}ms${snippet ? `: ${snippet}` : ""}`,
      );
    } catch (err) {
      await this.unload();
      throw err;
    }
  }

  private async probeServerHealthy(baseUrl: string): Promise<boolean> {
    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return true;
      if (res.status === 404) {
        const rootRes = await fetch(`${baseUrl}/`, {
          signal: AbortSignal.timeout(1000),
        });
        return rootRes.ok;
      }
      return false;
    } catch {
      return false;
    }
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

  private async resolveLaunchSpec(): Promise<LocalLaunchSpec | null> {
    if (this.opts.spawnCommand) {
      const model = this.config.localModel?.trim() ?? "";
      const args = (this.opts.spawnArgs ?? []).map((arg) =>
        arg.replaceAll("{port}", String(this.port)).replaceAll("{model}", model),
      );
      return { mode: "server", command: this.opts.spawnCommand, args };
    }

    if (this.opts.cliCommand) {
      return {
        mode: "cli",
        kind: "custom",
        command: this.opts.cliCommand,
        args: this.opts.cliArgs,
      };
    }

    if (this.config.localBin?.trim()) {
      const bin = await resolveExecutable(this.config.localBin.trim());
      if (!bin) return null;
      const lower = basename(bin).toLowerCase();
      if (lower.includes("server")) {
        return {
          mode: "server",
          command: bin,
          args: this.buildWhisperServerArgs(),
        };
      }
      if (lower.includes("mlx")) {
        return { mode: "cli", kind: "mlx_whisper", command: bin };
      }
      return { mode: "cli", kind: "whisper-cli", command: bin };
    }

    const whisperServer = await resolveExecutable("whisper-server");
    if (whisperServer) {
      return {
        mode: "server",
        command: whisperServer,
        args: this.buildWhisperServerArgs(),
      };
    }

    const whisperCli = await resolveExecutable("whisper-cli");
    if (whisperCli) {
      return { mode: "cli", kind: "whisper-cli", command: whisperCli };
    }

    const mlxWhisper = await resolveExecutable("mlx_whisper");
    if (mlxWhisper) {
      return { mode: "cli", kind: "mlx_whisper", command: mlxWhisper };
    }

    return null;
  }

  private buildWhisperServerArgs(): string[] {
    const args = ["--host", "127.0.0.1", "--port", String(this.port)];
    if (this.config.localModel?.trim()) {
      args.unshift("-m", this.config.localModel.trim());
    }
    return args;
  }
}
