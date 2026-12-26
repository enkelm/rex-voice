import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fixWavHeader, probeAudioDurationMs } from "../audio/player.js";
import type {
  SynthesizeOptions,
  SynthesizeResult,
  TtsAdapter,
  TtsConfig,
  TtsWorkerStatus,
} from "../types.js";

export interface HttpTtsAdapterOptions {
  timeoutMs?: number;
}

function resolveSpeechEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/audio/speech")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/audio/speech`;
  }
  return `${trimmed}/v1/audio/speech`;
}

function normalizeMimeType(contentType: string | null): string {
  if (!contentType) return "audio/wav";
  const base = contentType.split(";")[0]?.trim().toLowerCase();
  return base || "audio/wav";
}

export class HttpTtsAdapter implements TtsAdapter {
  readonly name = "http" as const;

  private readonly config: TtsConfig;
  private readonly timeoutMs: number;
  private lastUsedAt?: string;

  constructor(config: TtsConfig, opts: HttpTtsAdapterOptions = {}) {
    this.config = config;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(this.config.httpUrl?.trim());
  }

  async synthesize(text: string, opts: SynthesizeOptions): Promise<SynthesizeResult> {
    const baseUrl = this.config.httpUrl?.trim();
    if (!baseUrl) {
      throw new Error("HTTP TTS backend is not configured (missing tts.httpUrl)");
    }

    const cleaned = text.trim();
    if (!cleaned) {
      throw new Error("Cannot synthesize empty text");
    }

    const endpoint = resolveSpeechEndpoint(baseUrl);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.config.httpApiKey?.trim()) {
      headers.Authorization = `Bearer ${this.config.httpApiKey.trim()}`;
    }

    const body = JSON.stringify({
      model: this.config.httpModel?.trim() || "kokoro",
      input: cleaned,
      voice: opts.voice?.trim() || this.config.defaultVoice?.trim() || "alloy",
      response_format: "wav",
    });

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;

    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body,
      signal,
    });

    if (!response.ok) {
      const errorText = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(
        `HTTP TTS request failed (${response.status} ${response.statusText})${errorText ? `: ${errorText}` : ""}`,
      );
    }

    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const mimeType = normalizeMimeType(response.headers.get("content-type"));
    const finalBuffer = mimeType.includes("wav") ? fixWavHeader(rawBuffer) : rawBuffer;

    await mkdir(dirname(opts.outputPath), { recursive: true });
    await writeFile(opts.outputPath, finalBuffer);

    this.lastUsedAt = new Date().toISOString();
    const durationMs = await probeAudioDurationMs(opts.outputPath);

    return {
      audioPath: opts.outputPath,
      durationMs,
      mimeType,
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
    // External HTTP TTS server lifecycle is managed out-of-process.
  }
}
