import { isValidCueName } from "../audio/cues.js";
import { isWorkerPane } from "../audio/rex-probe.js";
import type { CueName, SubagentMode } from "../types.js";
import { getEffectiveTurnText, type ParsedHookTurn } from "./adapters.js";

export type SubagentPolicyMode = SubagentMode;

export interface SubagentPolicyOptions {
  mode?: SubagentPolicyMode;
  cue?: CueName;
}

export type IngestAction = "speak" | "cue" | "suppress";

export interface TurnDecision {
  action: IngestAction;
  reason?: string;
  text?: string;
  cue?: CueName;
}

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 && trimmed !== "0" && trimmed !== "false" && trimmed !== "no";
}

export function isWorkerPaneEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isWorkerPane(env);
}

/**
 * Resolves how delegated subagent and worker-pane turns are handled across all harnesses:
 *  1. Explicit `REX_VOICE_SUBAGENT_MODE=suppress|cue|speak`
 *  2. Legacy opt-in overrides `REX_VOICE_ALLOW_SUBAGENT=1` or `REX_VOICE_ALLOW_WORKER=1` -> `speak`
 *  3. Configured mode (project `.rex-voice.json` > global `config.json` `audio.subagentMode`)
 *  4. Default -> `suppress`
 */
export function resolveSubagentPolicy(
  env: NodeJS.ProcessEnv = process.env,
  opts?: SubagentPolicyOptions,
): SubagentPolicyMode {
  const envMode = env.REX_VOICE_SUBAGENT_MODE?.trim().toLowerCase();
  if (envMode === "suppress" || envMode === "cue" || envMode === "speak") {
    return envMode;
  }
  if (isTruthyEnv(env.REX_VOICE_ALLOW_SUBAGENT) || isTruthyEnv(env.REX_VOICE_ALLOW_WORKER)) {
    return "speak";
  }
  const configured = opts?.mode?.trim().toLowerCase();
  if (configured === "suppress" || configured === "cue" || configured === "speak") {
    return configured;
  }
  return "suppress";
}

/**
 * Resolves the earcon played when subagent policy is `cue`:
 *  1. Explicit `REX_VOICE_SUBAGENT_CUE`
 *  2. Configured cue (project `.rex-voice.json` > global `config.json` `audio.subagentCue`)
 *  3. Default -> `done`
 */
export function resolveSubagentCue(
  env: NodeJS.ProcessEnv = process.env,
  opts?: SubagentPolicyOptions,
): CueName {
  const envCue = env.REX_VOICE_SUBAGENT_CUE?.trim().toLowerCase();
  if (envCue && isValidCueName(envCue)) {
    return envCue;
  }
  const configured = opts?.cue?.trim().toLowerCase();
  if (configured && isValidCueName(configured)) {
    return configured;
  }
  return "done";
}

export function isSubagentAllowedEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSubagentPolicy(env) === "speak";
}

/**
 * Applies the shared subagent and worker-pane ingestion policy to a normalized harness turn.
 */
export function decideStopHookAction(
  parsed: ParsedHookTurn | null,
  env: NodeJS.ProcessEnv = process.env,
  opts?: SubagentPolicyOptions,
): TurnDecision {
  const policy = resolveSubagentPolicy(env, opts);
  const isWorker = isWorkerPaneEnv(env);

  if (!parsed) {
    if (isWorker && policy === "suppress") {
      return { action: "suppress", reason: "worker-pane" };
    }
    return { action: "suppress", reason: "no-assistant-text" };
  }

  const isSubagentTurn = Boolean(parsed.isSubagent || parsed.subagent);
  if (!isSubagentTurn && !isWorker) {
    const text = getEffectiveTurnText(parsed);
    if (!text) {
      return { action: "suppress", reason: "no-assistant-text" };
    }
    return { action: "speak", text };
  }

  const reasonPrefix = !isSubagentTurn && isWorker ? "worker-pane" : "subagent";

  if (policy === "cue") {
    return {
      action: "cue",
      reason: `${reasonPrefix}-cue`,
      cue: resolveSubagentCue(env, opts),
    };
  }
  if (policy === "speak") {
    const text = getEffectiveTurnText(parsed);
    if (!text) {
      return { action: "suppress", reason: "no-assistant-text" };
    }
    return { action: "speak", text };
  }
  return { action: "suppress", reason: reasonPrefix };
}
