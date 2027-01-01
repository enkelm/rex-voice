import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CueName } from "../types.js";
import { buildWavBuffer } from "./wav.js";

export const CUE_NAMES: readonly CueName[] = [
  "info",
  "success",
  "warn",
  "error",
  "prompt",
  "done",
] as const;

const CUE_NAME_SET: ReadonlySet<string> = new Set(CUE_NAMES);

const CUE_SAMPLE_RATE = 24_000;
const CUE_CHANNELS = 1;
const CUE_BITS_PER_SAMPLE = 16;

interface ToneNote {
  /** Start offset in seconds within the cue. */
  startSec: number;
  /** Duration in seconds. */
  durationSec: number;
  /** Starting frequency in Hz. */
  freqStart: number;
  /** Ending frequency in Hz (defaults to freqStart). */
  freqEnd?: number;
  /** Glide duration in seconds (defaults to full durationSec if freqEnd differs). */
  glideSec?: number;
  /** Relative gain for this note (0..1 before final peak scaling). */
  gain: number;
  /** Attack time in seconds. */
  attackSec?: number;
  /** Soft 2nd harmonic mix ratio (0..1). */
  harmonic2?: number;
  /** Soft 3rd harmonic mix ratio (0..1). */
  harmonic3?: number;
  /** Exponential decay rate (higher decays faster). */
  decayRate?: number;
}

export function isValidCueName(value: unknown): value is CueName {
  return typeof value === "string" && CUE_NAME_SET.has(value);
}

function renderCueNotes(totalDurationMs: number, notes: ToneNote[], targetPeak = 0.25): Buffer {
  const totalSamples = Math.round((totalDurationMs / 1000) * CUE_SAMPLE_RATE);
  const mix = new Float64Array(totalSamples);

  for (const note of notes) {
    const startIdx = Math.max(0, Math.round(note.startSec * CUE_SAMPLE_RATE));
    const noteSamples = Math.round(note.durationSec * CUE_SAMPLE_RATE);
    const endIdx = Math.min(totalSamples, startIdx + noteSamples);
    const attackSec = note.attackSec ?? 0.008;
    const harmonic2 = note.harmonic2 ?? 0.16;
    const harmonic3 = note.harmonic3 ?? 0.03;
    const decayRate = note.decayRate ?? 6.5;
    const freqEnd = note.freqEnd ?? note.freqStart;
    const glideSec = note.glideSec ?? note.durationSec;

    let phase = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const t = (i - startIdx) / CUE_SAMPLE_RATE;
      const progress = (i - startIdx) / Math.max(1, noteSamples - 1);

      // Smooth frequency glide using cosine ease if freqStart !== freqEnd.
      let freq = note.freqStart;
      if (freqEnd !== note.freqStart && glideSec > 0) {
        const g = Math.min(1, t / glideSec);
        const eased = 0.5 - 0.5 * Math.cos(Math.PI * g);
        freq = note.freqStart + (freqEnd - note.freqStart) * eased;
      }

      phase += (2 * Math.PI * freq) / CUE_SAMPLE_RATE;

      // Smooth raised-cosine attack + exponential decay with soft tail fade-out.
      const attackEnv =
        t < attackSec ? 0.5 - 0.5 * Math.cos((Math.PI * t) / Math.max(1e-6, attackSec)) : 1;
      const decayEnv = Math.exp(-decayRate * t);
      const tailFade = progress > 0.85 ? 0.5 * (1 + Math.cos((Math.PI * (progress - 0.85)) / 0.15)) : 1;
      const env = attackEnv * decayEnv * tailFade;

      // Overtones decay slightly faster than the fundamental for a warm bell/marimba feel.
      const overtoneDecay = Math.exp(-decayRate * 1.6 * t);
      const sample =
        Math.sin(phase) +
        harmonic2 * overtoneDecay * Math.sin(2 * phase) +
        harmonic3 * overtoneDecay * Math.sin(3 * phase);

      mix[i] = (mix[i] ?? 0) + sample * env * note.gain;
    }
  }

  let maxAbs = 0;
  for (let i = 0; i < totalSamples; i++) {
    const a = Math.abs(mix[i] ?? 0);
    if (a > maxAbs) maxAbs = a;
  }

  const scale = maxAbs > 0 ? targetPeak / maxAbs : 0;
  const pcm = Buffer.allocUnsafe(totalSamples * 2);
  for (let i = 0; i < totalSamples; i++) {
    const normalized = (mix[i] ?? 0) * scale;
    const clamped = Math.max(-1, Math.min(1, normalized));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }

  return buildWavBuffer(pcm, {
    sampleRate: CUE_SAMPLE_RATE,
    numChannels: CUE_CHANNELS,
    bitsPerSample: CUE_BITS_PER_SAMPLE,
  });
}

/**
 * Procedurally synthesize a subtle, pleasant 24 kHz mono 16-bit PCM WAV earcon.
 */
export function generateCueWav(cue: CueName): Buffer {
  switch (cue) {
    case "info":
      // Gentle soft chime: E5 (659.25 Hz) -> A5 (880 Hz) short glide.
      return renderCueNotes(
        200,
        [
          {
            startSec: 0,
            durationSec: 0.195,
            freqStart: 659.25,
            freqEnd: 880,
            glideSec: 0.045,
            gain: 1.0,
            attackSec: 0.008,
            harmonic2: 0.14,
            harmonic3: 0.02,
            decayRate: 9.0,
          },
        ],
        0.24,
      );

    case "success":
      // Warm rising fifth two-note chime: C5 (523.25 Hz) -> G5 (783.99 Hz).
      return renderCueNotes(
        280,
        [
          {
            startSec: 0,
            durationSec: 0.15,
            freqStart: 523.25,
            gain: 0.9,
            attackSec: 0.007,
            harmonic2: 0.18,
            harmonic3: 0.03,
            decayRate: 9.5,
          },
          {
            startSec: 0.09,
            durationSec: 0.185,
            freqStart: 783.99,
            gain: 1.0,
            attackSec: 0.007,
            harmonic2: 0.16,
            harmonic3: 0.03,
            decayRate: 7.5,
          },
        ],
        0.25,
      );

    case "done":
      // Crisp soft two-tone resolution: A4 (440 Hz) -> E5 (659.25 Hz).
      return renderCueNotes(
        240,
        [
          {
            startSec: 0,
            durationSec: 0.12,
            freqStart: 440,
            gain: 0.88,
            attackSec: 0.006,
            harmonic2: 0.15,
            harmonic3: 0.02,
            decayRate: 11.0,
          },
          {
            startSec: 0.08,
            durationSec: 0.155,
            freqStart: 659.25,
            gain: 1.0,
            attackSec: 0.006,
            harmonic2: 0.15,
            harmonic3: 0.02,
            decayRate: 9.0,
          },
        ],
        0.24,
      );

    case "warn":
      // Attentive double mid-tone pulse: F4 (349.23 Hz) -> F4 (349.23 Hz).
      return renderCueNotes(
        260,
        [
          {
            startSec: 0,
            durationSec: 0.105,
            freqStart: 349.23,
            gain: 0.95,
            attackSec: 0.006,
            harmonic2: 0.22,
            harmonic3: 0.05,
            decayRate: 12.0,
          },
          {
            startSec: 0.135,
            durationSec: 0.12,
            freqStart: 349.23,
            gain: 1.0,
            attackSec: 0.006,
            harmonic2: 0.22,
            harmonic3: 0.05,
            decayRate: 10.5,
          },
        ],
        0.26,
      );

    case "error":
      // Low soft descending two-tone thud: E4 (329.63 Hz) -> C4 (261.63 Hz).
      return renderCueNotes(
        280,
        [
          {
            startSec: 0,
            durationSec: 0.13,
            freqStart: 329.63,
            gain: 0.92,
            attackSec: 0.007,
            harmonic2: 0.2,
            harmonic3: 0.04,
            decayRate: 10.0,
          },
          {
            startSec: 0.105,
            durationSec: 0.17,
            freqStart: 261.63,
            gain: 1.0,
            attackSec: 0.008,
            harmonic2: 0.18,
            harmonic3: 0.03,
            decayRate: 8.5,
          },
        ],
        0.26,
      );

    case "prompt":
      // Bright inquisitive rising three-note chime: D5 (587.33 Hz) -> A5 (880 Hz) -> B5 (987.77 Hz).
      return renderCueNotes(
        320,
        [
          {
            startSec: 0,
            durationSec: 0.11,
            freqStart: 587.33,
            gain: 0.85,
            attackSec: 0.006,
            harmonic2: 0.16,
            harmonic3: 0.03,
            decayRate: 11.5,
          },
          {
            startSec: 0.085,
            durationSec: 0.115,
            freqStart: 880,
            gain: 0.95,
            attackSec: 0.006,
            harmonic2: 0.14,
            harmonic3: 0.02,
            decayRate: 10.5,
          },
          {
            startSec: 0.175,
            durationSec: 0.14,
            freqStart: 987.77,
            gain: 1.0,
            attackSec: 0.006,
            harmonic2: 0.12,
            harmonic3: 0.02,
            decayRate: 9.0,
          },
        ],
        0.24,
      );
  }
}

/**
 * Resolve the on-disk WAV path for a cue.
 * If `<dataDir>/cues/<cue>.custom.wav` exists, it takes precedence.
 * Otherwise `<dataDir>/cues/<cue>.wav` is synthesized and cached on first use.
 */
export function resolveCueAudioPath(cue: CueName, dataDir: string): string {
  const cuesDir = join(dataDir, "cues");
  const customPath = join(cuesDir, `${cue}.custom.wav`);
  if (existsSync(customPath)) {
    return customPath;
  }

  const cachedPath = join(cuesDir, `${cue}.wav`);
  if (!existsSync(cachedPath)) {
    mkdirSync(cuesDir, { recursive: true });
    writeFileSync(cachedPath, generateCueWav(cue));
  }
  return cachedPath;
}
