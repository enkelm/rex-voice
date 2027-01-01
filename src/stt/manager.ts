import type {
  SttAdapter,
  SttBackendName,
  SttConfig,
  SttWorkerStatus,
  TranscribeOptions,
  TranscribeResult,
} from "../types.js";
import { HttpSttAdapter } from "./http.js";
import { LocalWhisperSttAdapter } from "./local-whisper.js";

export interface SttManagerOptions {
  localWhisper?: SttAdapter;
  http?: SttAdapter;
}

export class SttManager implements SttAdapter {
  private readonly config: SttConfig;
  private readonly localWhisper: SttAdapter;
  private readonly http: SttAdapter;
  private current: SttAdapter;

  constructor(config: SttConfig, opts: SttManagerOptions = {}) {
    this.config = config;
    this.localWhisper = opts.localWhisper ?? new LocalWhisperSttAdapter(config);
    this.http = opts.http ?? new HttpSttAdapter(config);
    this.current = this.initialAdapter();
  }

  get name(): SttBackendName {
    return this.current.name;
  }

  activeAdapter(): SttAdapter {
    return this.current;
  }

  async isAvailable(): Promise<boolean> {
    for (const adapter of this.candidateOrder()) {
      try {
        if (await adapter.isAvailable()) {
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  async transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
    const candidates = this.candidateOrder();
    const errors: string[] = [];

    for (const adapter of candidates) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new Error("STT transcription aborted");
      }

      let available = false;
      try {
        available = await adapter.isAvailable();
      } catch {
        available = false;
      }
      if (!available) continue;

      try {
        const result = await adapter.transcribe(audio, opts);
        this.current = adapter;
        return result;
      } catch (err) {
        if (opts.signal?.aborted) {
          throw err;
        }
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${adapter.name}: ${message}`);
      }
    }

    throw new Error(
      errors.length > 0
        ? `All STT backends failed (${errors.join("; ")})`
        : "No available STT backend found",
    );
  }

  status(): SttWorkerStatus {
    const localStatus = this.localWhisper.status();
    if (localStatus.warm) {
      return localStatus;
    }
    return this.current.status();
  }

  async unload(): Promise<void> {
    const unique = new Set<SttAdapter>([this.localWhisper, this.http]);
    await Promise.allSettled(Array.from(unique, (adapter) => adapter.unload()));
  }

  private initialAdapter(): SttAdapter {
    switch (this.config.backend) {
      case "http":
        return this.http;
      case "local-whisper":
      case "auto":
      default:
        return this.localWhisper;
    }
  }

  private candidateOrder(): SttAdapter[] {
    switch (this.config.backend) {
      case "http":
        return [this.http, this.localWhisper];
      case "local-whisper":
      case "auto":
      default:
        return [this.localWhisper, this.http];
    }
  }
}
