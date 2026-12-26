import type {
  SynthesizeOptions,
  SynthesizeResult,
  TtsAdapter,
  TtsBackendName,
  TtsConfig,
  TtsWorkerStatus,
} from "../types.js";
import { HttpTtsAdapter } from "./http.js";
import { PocketTtsAdapter } from "./pocket-tts.js";
import { SayTtsAdapter } from "./say.js";

export interface TtsManagerOptions {
  pocketTts?: TtsAdapter;
  http?: TtsAdapter;
  say?: TtsAdapter;
}

export class TtsManager implements TtsAdapter {
  private readonly config: TtsConfig;
  private readonly pocketTts: TtsAdapter;
  private readonly http: TtsAdapter;
  private readonly say: TtsAdapter;
  private current: TtsAdapter;

  constructor(config: TtsConfig, opts: TtsManagerOptions = {}) {
    this.config = config;
    this.pocketTts = opts.pocketTts ?? new PocketTtsAdapter(config);
    this.http = opts.http ?? new HttpTtsAdapter(config);
    this.say = opts.say ?? new SayTtsAdapter(config);
    this.current = this.initialAdapter();
  }

  get name(): TtsBackendName {
    return this.current.name;
  }

  activeAdapter(): TtsAdapter {
    return this.current;
  }

  async isAvailable(): Promise<boolean> {
    for (const adapter of this.candidateOrder()) {
      if (await adapter.isAvailable()) {
        return true;
      }
    }
    return false;
  }

  async synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult> {
    const candidates = this.candidateOrder();
    const errors: string[] = [];

    for (const adapter of candidates) {
      if (opts.signal?.aborted) {
        throw opts.signal.reason ?? new Error("TTS synthesis aborted");
      }

      let available = false;
      try {
        available = await adapter.isAvailable();
      } catch {
        available = false;
      }
      if (!available) continue;

      try {
        const result = await adapter.synthesize(text, opts);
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
        ? `All TTS backends failed (${errors.join("; ")})`
        : "No available TTS backend found",
    );
  }

  status(): TtsWorkerStatus {
    const pocketStatus = this.pocketTts.status();
    if (pocketStatus.warm) {
      return pocketStatus;
    }
    return this.current.status();
  }

  async unload(): Promise<void> {
    const unique = new Set<TtsAdapter>([this.pocketTts, this.http, this.say]);
    await Promise.allSettled(Array.from(unique, (adapter) => adapter.unload()));
  }

  private initialAdapter(): TtsAdapter {
    switch (this.config.backend) {
      case "say":
        return this.say;
      case "http":
      case "kokoro":
        return this.http;
      case "pocket-tts":
        return this.pocketTts;
      case "auto":
      default:
        return this.pocketTts;
    }
  }

  private candidateOrder(): TtsAdapter[] {
    switch (this.config.backend) {
      case "say":
        return [this.say];
      case "http":
      case "kokoro":
        return [this.http, this.say];
      case "pocket-tts":
        return [this.pocketTts, this.http, this.say];
      case "auto":
      default:
        return [this.pocketTts, this.http, this.say];
    }
  }
}
