import type {
  SttAdapter,
  SttConfig,
  SttWorkerStatus,
  TranscribeOptions,
  TranscribeResult,
} from "../types.js";

export interface HttpSttAdapterOptions {
  timeoutMs?: number;
}

export function resolveTranscriptionEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/transcriptions")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/audio/transcriptions`;
  }
  return `${trimmed}/v1/audio/transcriptions`;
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

function parseTranscriptionBody(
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

export class HttpSttAdapter implements SttAdapter {
  readonly name = "http" as const;

  private readonly config: SttConfig;
  private readonly timeoutMs: number;
  private lastUsedAt?: string;

  constructor(config: SttConfig, opts: HttpSttAdapterOptions = {}) {
    this.config = config;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  async isAvailable(): Promise<boolean> {
    return Boolean(this.config.httpUrl?.trim());
  }

  async transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<TranscribeResult> {
    const baseUrl = this.config.httpUrl?.trim();
    if (!baseUrl) {
      throw new Error("HTTP STT backend is not configured (missing stt.httpUrl)");
    }
    if (audio.length === 0) {
      throw new Error("Cannot transcribe empty audio buffer");
    }

    const endpoint = resolveTranscriptionEndpoint(baseUrl);
    const mimeType = opts.mimeType?.trim() || "audio/wav";
    const filename = opts.filename?.trim() || defaultFilenameForMime(mimeType);
    const language = opts.language?.trim() || this.config.language?.trim() || undefined;

    const form = new FormData();
    const blob = new Blob([new Uint8Array(audio)], { type: mimeType });
    form.set("file", blob, filename);
    form.set("model", this.config.httpModel?.trim() || "whisper-1");
    if (language) {
      form.set("language", language);
    }
    if (opts.prompt?.trim()) {
      form.set("prompt", opts.prompt.trim());
    }

    const headers: Record<string, string> = {};
    if (this.config.httpApiKey?.trim()) {
      headers.Authorization = `Bearer ${this.config.httpApiKey.trim()}`;
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, timeoutSignal])
      : timeoutSignal;

    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: form,
      signal,
    });

    if (!response.ok) {
      const errText = (await response.text().catch(() => "")).slice(0, 300);
      throw new Error(
        `HTTP STT request failed (${response.status} ${response.statusText})${errText ? `: ${errText}` : ""}`,
      );
    }

    const rawText = await response.text();
    const parsed = parseTranscriptionBody(rawText, response.headers.get("content-type"), language);
    this.lastUsedAt = new Date().toISOString();

    return {
      text: parsed.text,
      ...(parsed.language ? { language: parsed.language } : {}),
      ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      backend: this.name,
    };
  }

  status(): SttWorkerStatus {
    return {
      backend: this.name,
      warm: false,
      rssBytes: 0,
      ...(this.lastUsedAt ? { lastUsedAt: this.lastUsedAt } : {}),
      idleTimeoutMs: 0,
    };
  }

  async unload(): Promise<void> {
    // External HTTP STT server lifecycle is managed out-of-process.
  }
}
