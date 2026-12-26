import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { probeAudioDurationMs } from "../audio/player.js";
import type {
  SynthesizeOptions,
  SynthesizeResult,
  TtsAdapter,
  TtsConfig,
  TtsWorkerStatus,
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface SayTtsAdapterOptions {
  sayBin?: string;
  platform?: NodeJS.Platform;
}

export class SayTtsAdapter implements TtsAdapter {
  readonly name = "say" as const;

  private readonly config: TtsConfig;
  private readonly sayBin: string;
  private readonly platform: NodeJS.Platform;
  private lastUsedAt?: string;
  private installedVoices?: Set<string>;

  constructor(config: TtsConfig, opts: SayTtsAdapterOptions = {}) {
    this.config = config;
    this.sayBin = opts.sayBin ?? "/usr/bin/say";
    this.platform = opts.platform ?? process.platform;
  }

  async isAvailable(): Promise<boolean> {
    if (this.platform !== "darwin") return false;
    try {
      await access(this.sayBin, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  async synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult> {
    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("Cannot synthesize empty text");
    }

    await mkdir(dirname(opts.outputPath), { recursive: true });

    const voice = await this.resolveMacVoice(opts.voice);
    const args: string[] = [];
    if (voice) {
      args.push("-v", voice);
    }
    if (typeof this.config.sayRate === "number" && Number.isFinite(this.config.sayRate)) {
      args.push("-r", String(Math.round(this.config.sayRate)));
    }
    args.push("-o", opts.outputPath, "--data-format=LEI16@24000", cleaned);

    try {
      await execFileAsync(this.sayBin, args, {
        signal: opts.signal,
        timeout: 30_000,
      });
    } catch (err) {
      // If a configured/requested voice is missing on macOS, retry cleanly with default system voice.
      if (voice && !opts.signal?.aborted) {
        const fallbackArgs: string[] = [];
        if (typeof this.config.sayRate === "number" && Number.isFinite(this.config.sayRate)) {
          fallbackArgs.push("-r", String(Math.round(this.config.sayRate)));
        }
        fallbackArgs.push("-o", opts.outputPath, "--data-format=LEI16@24000", cleaned);
        await execFileAsync(this.sayBin, fallbackArgs, {
          signal: opts.signal,
          timeout: 30_000,
        });
      } else {
        throw err;
      }
    }

    this.lastUsedAt = new Date().toISOString();
    const durationMs = await probeAudioDurationMs(opts.outputPath);

    return {
      audioPath: opts.outputPath,
      durationMs,
      mimeType: "audio/wav",
      backend: this.name,
    };
  }

  status(): TtsWorkerStatus {
    return {
      backend: this.name,
      warm: false,
      rssBytes: 0,
      ...(this.lastUsedAt ? { lastUsedAt: this.lastUsedAt } : {}),
      idleTimeoutMs: 0,
    };
  }

  async unload(): Promise<void> {
    // macOS `say` is stateless per invocation (0 resident RAM).
  }

  private async resolveMacVoice(requested?: string): Promise<string | undefined> {
    const preferred = this.config.sayVoice?.trim();
    if (preferred) return preferred;

    const candidate = requested?.trim();
    if (!candidate) return undefined;

    const voices = await this.getInstalledVoices();
    if (!voices) return undefined;

    if (voices.has(candidate.toLowerCase())) {
      return candidate;
    }
    return undefined;
  }

  private async getInstalledVoices(): Promise<Set<string> | undefined> {
    if (this.installedVoices) return this.installedVoices;
    try {
      const { stdout } = await execFileAsync(this.sayBin, ["-v", "?"], {
        timeout: 3000,
        maxBuffer: 1024 * 1024,
      });
      const set = new Set<string>();
      for (const line of stdout.split(/\r?\n/)) {
        // Format: "Samantha            en_US    # Hello, my name is Samantha."
        const match = line.match(/^(.+?)\s+[a-z]{2,3}[_-][A-Z0-9]{2,}\s+#/);
        if (match?.[1]) {
          set.add(match[1].trim().toLowerCase());
        }
      }
      this.installedVoices = set;
      return set;
    } catch {
      return undefined;
    }
  }
}
