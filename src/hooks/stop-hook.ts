import { loadConfig } from "../config.js";
import { VoiceDaemonClient } from "../daemon/client.js";
import { loadProjectConfig, mergeSummarizeConfig } from "../project-config.js";
import type {
  CueRequest,
  CueResponse,
  RexVoiceConfig,
  SpeakRequest,
  SpeakResponse,
} from "../types.js";
import {
  adapterForKind,
  getEffectiveTurnText,
  HARNESS_ADAPTERS,
  type HarnessAdapter,
  type ParsedHookTurn,
  type StopHookKind,
  type SubagentInfo,
} from "./adapters.js";
import { condenseForSpeech } from "./condense.js";
import {
  decideStopHookAction,
  isSubagentAllowedEnv,
  isWorkerPaneEnv,
  resolveSubagentCue,
  resolveSubagentPolicy,
  type IngestAction,
  type SubagentPolicyMode,
  type SubagentPolicyOptions,
  type TurnDecision,
} from "./policy.js";
import {
  extractAssistantFromTranscript,
  isRecord,
  TranscriptReader,
} from "./transcript.js";

export {
  adapterForKind,
  decideStopHookAction,
  extractAssistantFromTranscript,
  getEffectiveTurnText,
  HARNESS_ADAPTERS,
  isSubagentAllowedEnv,
  isWorkerPaneEnv,
  resolveSubagentCue,
  resolveSubagentPolicy,
  TranscriptReader,
  type HarnessAdapter,
  type IngestAction,
  type ParsedHookTurn,
  type StopHookKind,
  type SubagentInfo,
  type SubagentPolicyMode,
  type SubagentPolicyOptions,
  type TurnDecision,
};

export interface StopHookClient {
  ensureDaemon(opts?: { timeoutMs?: number }): Promise<boolean>;
  speak(req: SpeakRequest, timeoutMs?: number): Promise<SpeakResponse>;
  playCue?(req: CueRequest, timeoutMs?: number): Promise<CueResponse>;
}

export interface RunStopHookOptions {
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  config?: RexVoiceConfig;
  client?: StopHookClient;
}

export interface RunStopHookResult {
  spoken: boolean;
  cued?: boolean;
  reason?: string;
  clipId?: string;
}

function parsePayload(stdinText: string): Record<string, unknown> {
  const trimmed = stdinText.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function parseStopHookInput(
  kind: StopHookKind,
  stdinText: string,
): Promise<ParsedHookTurn | null> {
  const payload = parsePayload(stdinText);
  return adapterForKind(kind).extract(payload, new TranscriptReader());
}

async function readStdin(timeoutMs = 2000): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

export async function runStopHook(
  kind: StopHookKind,
  opts: RunStopHookOptions = {},
): Promise<RunStopHookResult> {
  try {
    const env = opts.env ?? process.env;
    const config = opts.config ?? loadConfig();
    const fallbackCwd = opts.cwd ?? process.cwd();

    if (opts.stdinText === undefined && isWorkerPaneEnv(env)) {
      const fallbackProj = loadProjectConfig(fallbackCwd);
      const fallbackPolicy = resolveSubagentPolicy(env, {
        mode: fallbackProj.subagentMode ?? config.audio.subagentMode,
        cue: fallbackProj.subagentCue ?? config.audio.subagentCue,
      });
      if (fallbackPolicy === "suppress") {
        return { spoken: false, reason: "worker-pane" };
      }
    }

    const stdinText = opts.stdinText !== undefined ? opts.stdinText : await readStdin();
    const parsed = await parseStopHookInput(kind, stdinText);
    const cwd = parsed?.cwd ?? fallbackCwd;
    const projectConfig = loadProjectConfig(cwd);
    const decision = decideStopHookAction(parsed, env, {
      mode: projectConfig.subagentMode ?? config.audio.subagentMode,
      cue: projectConfig.subagentCue ?? config.audio.subagentCue,
    });
    if (decision.action === "suppress" || !parsed) {
      return { spoken: false, reason: decision.reason ?? "no-assistant-text" };
    }

    const client = opts.client ?? new VoiceDaemonClient(config);

    if (decision.action === "cue") {
      if (!client.playCue) {
        return { spoken: false, cued: false, reason: "cue-unsupported" };
      }
      const ready = await client.ensureDaemon({ timeoutMs: 3000 });
      if (!ready) {
        return { spoken: false, reason: "daemon-unreachable" };
      }
      const cueRes = await client.playCue(
        {
          cue: decision.cue ?? "done",
          blockId: env.REX_BLOCK?.trim() || undefined,
          cwd,
        },
        5_000,
      );
      return { spoken: false, cued: cueRes.played, reason: decision.reason };
    }

    const sourceText = decision.text ?? getEffectiveTurnText(parsed);
    const summarizeConfig = mergeSummarizeConfig(config.summarize, projectConfig);
    const spokenText = await condenseForSpeech(sourceText, summarizeConfig, {
      mode: projectConfig.condense,
      style: projectConfig.style,
    });
    if (!spokenText) {
      return { spoken: false, reason: "empty-condensed-text" };
    }

    const ready = await client.ensureDaemon({ timeoutMs: 3000 });
    if (!ready) {
      return { spoken: false, reason: "daemon-unreachable" };
    }

    const rawText = projectConfig.persistRawText === false ? undefined : sourceText;

    const response = await client.speak(
      {
        text: spokenText,
        ...(rawText !== undefined ? { rawText } : {}),
        agent: parsed.agent,
        source: "hook",
        condense: "never",
        turnKey: parsed.turnKey,
        sessionId: env.REX_SESSION?.trim() || undefined,
        blockId: env.REX_BLOCK?.trim() || undefined,
        cwd,
      },
      10_000,
    );

    if (response.skipped) {
      return {
        spoken: false,
        reason: response.reason ?? "skipped",
        clipId: response.clip.id || undefined,
      };
    }
    return { spoken: true, clipId: response.clip.id };
  } catch {
    // Stop hooks must never fail or block the host coding agent.
    return { spoken: false, reason: "error" };
  }
}
