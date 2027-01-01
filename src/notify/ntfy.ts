import { basename } from "node:path";
import type {
  ClipRecord,
  NotifierAdapter,
  NotifyOptions,
  NotifyResult,
  NtfyAction,
  NtfyConfig,
} from "../types.js";

export interface NtfyNotifierOptions {
  timeoutMs?: number;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatNtfyActionValue(raw: string, trim = false): string {
  const sanitized = trim
    ? raw.replace(/[\r\n]+/g, " ").trim()
    : raw.replace(/[\r\n]+/g, " ");
  const needsQuotes =
    sanitized.length === 0 ||
    /[,;"']/.test(sanitized) ||
    sanitized !== sanitized.trim();
  if (!needsQuotes) {
    return sanitized;
  }
  // Prefer single quotes when the value contains double quotes (e.g., JSON bodies) and no single quotes.
  if (sanitized.includes('"') && !sanitized.includes("'")) {
    return `'${sanitized}'`;
  }
  const escaped = sanitized.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function formatNtfyActionsHeader(actions: readonly NtfyAction[]): string {
  const parts: string[] = [];

  for (const action of actions) {
    const type = sanitizeHeaderValue(action.action);
    const label = formatNtfyActionValue(action.label, true);
    const url = formatNtfyActionValue(action.url, true);
    const tokens = [type, label, url];

    if (action.method?.trim()) {
      tokens.push(`method=${sanitizeHeaderValue(action.method).toUpperCase()}`);
    }

    if (action.headers) {
      for (const [rawKey, rawVal] of Object.entries(action.headers)) {
        const key = sanitizeHeaderValue(rawKey).replace(/[,;=\s]+/g, "");
        if (!key) continue;
        tokens.push(`headers.${key}=${formatNtfyActionValue(rawVal)}`);
      }
    }

    if (action.body !== undefined) {
      tokens.push(`body=${formatNtfyActionValue(action.body)}`);
    }

    if (action.clear !== undefined) {
      tokens.push(`clear=${action.clear ? "true" : "false"}`);
    }

    parts.push(tokens.join(", "));
  }

  return parts.join("; ");
}

export function formatNtfyTitle(clip: ClipRecord): string {
  const agent = clip.agent?.trim() || "rex-voice";
  const cwd = clip.cwd?.trim();
  if (!cwd) return sanitizeHeaderValue(agent);
  const project = basename(cwd.replace(/[\\/]+$/, ""));
  if (!project || project === "/" || project === ".") {
    return sanitizeHeaderValue(agent);
  }
  return sanitizeHeaderValue(`${agent} - ${project}`);
}

export class NtfyNotifier implements NotifierAdapter {
  readonly name = "ntfy";

  private readonly config: NtfyConfig;
  private readonly timeoutMs: number;

  constructor(config: NtfyConfig, opts: NtfyNotifierOptions = {}) {
    this.config = config;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
  }

  isConfigured(): boolean {
    return Boolean(
      this.config.enabled && this.config.serverUrl?.trim() && this.config.topic?.trim(),
    );
  }

  async notify(clip: ClipRecord, opts?: NotifyOptions): Promise<NotifyResult> {
    if (!this.isConfigured()) {
      return { sent: false, error: "ntfy notifier is not configured" };
    }

    const serverUrl = this.config.serverUrl.trim().replace(/\/+$/, "");
    const topic = this.config.topic!.trim().replace(/^\/+/, "");
    const endpoint = `${serverUrl}/${topic.split("/").map(encodeURIComponent).join("/")}`;

    const title = opts?.title?.trim()
      ? sanitizeHeaderValue(opts.title)
      : formatNtfyTitle(clip);
    const priority = opts?.priority || this.config.priority || "high";
    const tags = opts?.tags?.trim()
      ? sanitizeHeaderValue(opts.tags)
      : "loud_sound";

    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
      Title: title,
      Priority: priority,
      Tags: tags,
    };

    const clickUrl = this.resolveClickUrl(clip, opts);
    if (clickUrl) {
      headers.Click = sanitizeHeaderValue(clickUrl);
    }

    if (opts?.actions && opts.actions.length > 0) {
      const formattedActions = formatNtfyActionsHeader(opts.actions);
      if (formattedActions) {
        headers.Actions = formattedActions;
      }
    }

    const token = this.config.token?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body: clip.text,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (response.ok) {
        return { sent: true, statusCode: response.status };
      }

      return {
        sent: false,
        statusCode: response.status,
        error: `ntfy returned HTTP ${response.status} ${response.statusText}`.trim(),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : "ntfy request failed";
      // Ensure token is never accidentally leaked in any error message.
      const safeMessage = token ? message.replaceAll(token, "[REDACTED]") : message;
      return { sent: false, error: safeMessage };
    }
  }

  private resolveClickUrl(clip: ClipRecord, opts?: NotifyOptions): string | undefined {
    if (opts?.clickUrl?.trim()) {
      return opts.clickUrl.trim();
    }
    const baseUrl = this.config.clipBaseUrl?.trim().replace(/\/+$/, "");
    if (baseUrl && clip.id) {
      return `${baseUrl}/clips/${encodeURIComponent(clip.id)}`;
    }
    return undefined;
  }
}
