import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isValidCueName } from "./audio/cues.js";
import type {
  CondenseMode,
  CueName,
  SpeakStyle,
  SubagentMode,
  SummarizeConfig,
  TtsConfig,
  VoiceMode,
} from "./types.js";

export const PROJECT_CONFIG_FILENAME = ".rex-voice.json";

export interface ProjectSummarizeConfig {
  prompt?: string;
  maxDirectChars?: number;
  maxSpokenChars?: number;
}

export interface ProjectConfig {
  mode?: VoiceMode;
  voice?: string;
  agentVoices?: Record<string, string>;
  condense?: CondenseMode;
  style?: SpeakStyle;
  cue?: CueName;
  subagentMode?: SubagentMode;
  subagentCue?: CueName;
  summarize?: ProjectSummarizeConfig;
  pronunciations?: Record<string, string>;
  persistRawText?: boolean;
}

export interface ProjectConfigStats {
  hits: number;
  misses: number;
  reads: number;
}

interface CachedProjectEntry {
  mtimeNs: bigint;
  size: bigint;
  config: ProjectConfig;
}

const VALID_MODES = new Set<VoiceMode>(["off", "on", "auto"]);
const VALID_SUBAGENT_MODES = new Set<SubagentMode>(["suppress", "cue", "speak"]);
const VALID_CONDENSE = new Set<CondenseMode>(["auto", "always", "never"]);
const VALID_STYLES = new Set<SpeakStyle>(["memo", "alert", "brief", "verbatim"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const n = Math.floor(value);
  return n > 0 ? n : undefined;
}

function cloneProjectConfig(cfg: ProjectConfig): ProjectConfig {
  return {
    ...(cfg.mode !== undefined ? { mode: cfg.mode } : {}),
    ...(cfg.voice !== undefined ? { voice: cfg.voice } : {}),
    ...(cfg.agentVoices !== undefined ? { agentVoices: { ...cfg.agentVoices } } : {}),
    ...(cfg.condense !== undefined ? { condense: cfg.condense } : {}),
    ...(cfg.style !== undefined ? { style: cfg.style } : {}),
    ...(cfg.cue !== undefined ? { cue: cfg.cue } : {}),
    ...(cfg.subagentMode !== undefined ? { subagentMode: cfg.subagentMode } : {}),
    ...(cfg.subagentCue !== undefined ? { subagentCue: cfg.subagentCue } : {}),
    ...(cfg.summarize !== undefined ? { summarize: { ...cfg.summarize } } : {}),
    ...(cfg.pronunciations !== undefined ? { pronunciations: { ...cfg.pronunciations } } : {}),
    ...(cfg.persistRawText !== undefined ? { persistRawText: cfg.persistRawText } : {}),
  };
}

export function discoverProjectConfigPath(
  cwd?: string,
  homeDirOverride?: string,
): string | undefined {
  const trimmed = cwd?.trim();
  if (!trimmed) return undefined;

  let dir = resolve(trimmed);
  const rawHome = homeDirOverride !== undefined ? homeDirOverride.trim() : homedir().trim();
  const cleanHome = rawHome ? resolve(rawHome) : "";

  for (;;) {
    const candidate = join(dir, PROJECT_CONFIG_FILENAME);
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        return candidate;
      }
    } catch {
      // Missing or unreadable candidate; continue checking boundaries.
    }

    // Stop after checking a directory containing .git (file or directory for worktrees).
    if (existsSync(join(dir, ".git"))) {
      return undefined;
    }

    // Never cross above $HOME when cwd starts inside $HOME.
    if (cleanHome && dir === cleanHome) {
      return undefined;
    }

    const parent = dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Parses raw `.rex-voice.json` text using a strict security allowlist.
 * Malformed JSON fails open and returns an empty object.
 */
export function parseProjectConfig(raw: string): ProjectConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) {
    return {};
  }

  const cfg: ProjectConfig = {};

  if (typeof parsed.mode === "string") {
    const mode = parsed.mode.trim() as VoiceMode;
    if (VALID_MODES.has(mode)) {
      cfg.mode = mode;
    }
  }

  if (typeof parsed.voice === "string") {
    const voice = parsed.voice.trim();
    if (voice) {
      cfg.voice = voice;
    }
  }

  if (isPlainRecord(parsed.agentVoices)) {
    const voices: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed.agentVoices)) {
      if (typeof val !== "string") continue;
      const tk = key.trim();
      const tv = val.trim();
      if (tk && tv) {
        voices[tk] = tv;
      }
    }
    if (Object.keys(voices).length > 0) {
      cfg.agentVoices = voices;
    }
  }

  if (typeof parsed.condense === "string") {
    const condense = parsed.condense.trim() as CondenseMode;
    if (VALID_CONDENSE.has(condense)) {
      cfg.condense = condense;
    }
  }

  if (typeof parsed.style === "string") {
    const style = parsed.style.trim() as SpeakStyle;
    if (VALID_STYLES.has(style)) {
      cfg.style = style;
    }
  }

  if (typeof parsed.cue === "string") {
    const cue = parsed.cue.trim();
    if (isValidCueName(cue)) {
      cfg.cue = cue;
    }
  }

  if (typeof parsed.subagentMode === "string") {
    const subagentMode = parsed.subagentMode.trim().toLowerCase() as SubagentMode;
    if (VALID_SUBAGENT_MODES.has(subagentMode)) {
      cfg.subagentMode = subagentMode;
    }
  }

  if (typeof parsed.subagentCue === "string") {
    const subagentCue = parsed.subagentCue.trim().toLowerCase();
    if (isValidCueName(subagentCue)) {
      cfg.subagentCue = subagentCue;
    }
  }

  // Strictly allowlist only prompt, maxDirectChars, and maxSpokenChars under summarize.
  if (isPlainRecord(parsed.summarize)) {
    const sc: ProjectSummarizeConfig = {};
    if (typeof parsed.summarize.prompt === "string") {
      const prompt = parsed.summarize.prompt.trim();
      if (prompt) sc.prompt = prompt;
    }
    const maxDirectChars = positiveInt(parsed.summarize.maxDirectChars);
    if (maxDirectChars !== undefined) sc.maxDirectChars = maxDirectChars;
    const maxSpokenChars = positiveInt(parsed.summarize.maxSpokenChars);
    if (maxSpokenChars !== undefined) sc.maxSpokenChars = maxSpokenChars;
    if (Object.keys(sc).length > 0) {
      cfg.summarize = sc;
    }
  }

  if (isPlainRecord(parsed.pronunciations)) {
    const glossary: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed.pronunciations)) {
      if (typeof val !== "string") continue;
      const tk = key.trim();
      const tv = val.trim();
      if (tk && tv) {
        glossary[tk] = tv;
      }
    }
    if (Object.keys(glossary).length > 0) {
      cfg.pronunciations = glossary;
    }
  }

  if (typeof parsed.persistRawText === "boolean") {
    cfg.persistRawText = parsed.persistRawText;
  }

  return cfg;
}

export class ProjectConfigLoader {
  private readonly entries = new Map<string, CachedProjectEntry>();
  private readonly homeDirOverride?: string;
  private hits = 0;
  private misses = 0;
  private reads = 0;

  constructor(opts: { homeDir?: string } = {}) {
    this.homeDirOverride = opts.homeDir;
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
    this.reads = 0;
  }

  getStats(): ProjectConfigStats {
    return {
      hits: this.hits,
      misses: this.misses,
      reads: this.reads,
    };
  }

  load(cwd?: string): ProjectConfig {
    const path = discoverProjectConfigPath(cwd, this.homeDirOverride);
    if (!path) return {};

    let mtimeNs: bigint;
    let size: bigint;
    try {
      const st = statSync(path, { bigint: true });
      if (!st.isFile()) return {};
      mtimeNs = st.mtimeNs;
      size = st.size;
    } catch {
      return {};
    }

    const cached = this.entries.get(path);
    if (cached && cached.mtimeNs === mtimeNs && cached.size === size) {
      this.hits += 1;
      return cloneProjectConfig(cached.config);
    }

    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return {};
    }

    const parsed = parseProjectConfig(raw);
    if (this.entries.size >= 512) {
      this.entries.clear();
    }
    this.entries.set(path, { mtimeNs, size, config: parsed });
    this.misses += 1;
    this.reads += 1;
    return cloneProjectConfig(parsed);
  }
}

const defaultLoader = new ProjectConfigLoader();

export function loadProjectConfig(cwd?: string): ProjectConfig {
  return defaultLoader.load(cwd);
}

export function clearProjectConfigCache(): void {
  defaultLoader.clear();
}

/**
 * Resolves voice precedence:
 * explicit request voice > project agentVoices[agent] > project voice > global tts.agentVoices[agent] > global tts.defaultVoice.
 */
export function resolveVoice(
  explicitVoice: string | undefined,
  agent: string,
  proj: ProjectConfig,
  globalTts: Pick<TtsConfig, "agentVoices" | "defaultVoice">,
): string | undefined {
  const explicit = explicitVoice?.trim();
  if (explicit) return explicit;
  const projAgent = agent ? proj.agentVoices?.[agent]?.trim() : undefined;
  if (projAgent) return projAgent;
  const projVoice = proj.voice?.trim();
  if (projVoice) return projVoice;
  const globalAgent = agent ? globalTts.agentVoices?.[agent]?.trim() : undefined;
  if (globalAgent) return globalAgent;
  const globalDefault = globalTts.defaultVoice?.trim();
  return globalDefault || undefined;
}

/**
 * Overlays only safe project summarize fields onto the global SummarizeConfig.
 */
export function mergeSummarizeConfig(
  base: SummarizeConfig,
  proj: ProjectConfig,
): SummarizeConfig {
  if (!proj.summarize) return { ...base };
  return {
    ...base,
    ...(proj.summarize.prompt ? { prompt: proj.summarize.prompt } : {}),
    ...(proj.summarize.maxDirectChars !== undefined
      ? { maxDirectChars: proj.summarize.maxDirectChars }
      : {}),
    ...(proj.summarize.maxSpokenChars !== undefined
      ? { maxSpokenChars: proj.summarize.maxSpokenChars }
      : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Applies glossary pronunciation replacements to spoken text before TTS synthesis.
 * Keys are regex-escaped, matched case-insensitively on word/token boundaries,
 * and applied longest-key-first in a single pass.
 */
export function applyPronunciations(
  text: string,
  glossary?: Record<string, string>,
): string {
  if (!text || !glossary) return text;

  const entries: Array<{ key: string; replacement: string }> = [];
  for (const [rawKey, rawVal] of Object.entries(glossary)) {
    const key = rawKey.trim();
    const replacement = rawVal.trim();
    if (key && replacement) {
      entries.push({ key, replacement });
    }
  }
  if (entries.length === 0) return text;

  entries.sort((a, b) => {
    const lenA = Array.from(a.key).length;
    const lenB = Array.from(b.key).length;
    if (lenA !== lenB) return lenB - lenA;
    if (a.key.length !== b.key.length) return b.key.length - a.key.length;
    const lowA = a.key.toLowerCase();
    const lowB = b.key.toLowerCase();
    if (lowA !== lowB) return lowA < lowB ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  const lookup = new Map<string, string>();
  const escaped: string[] = [];
  for (const entry of entries) {
    const lower = entry.key.toLowerCase();
    if (!lookup.has(lower)) {
      lookup.set(lower, entry.replacement);
      escaped.push(escapeRegExp(entry.key));
    }
  }

  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${escaped.join("|")})(?![\\p{L}\\p{N}_])`,
    "giu",
  );

  return text.replace(pattern, (matched) => lookup.get(matched.toLowerCase()) ?? matched);
}
