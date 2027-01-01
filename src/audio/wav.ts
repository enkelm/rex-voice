import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fixWavHeader } from "./player.js";

export interface WavFormat {
  sampleRate: number;
  numChannels: number;
  bitsPerSample: number;
}

export interface ParsedWav extends WavFormat {
  audioFormat: number;
  pcmData: Buffer;
}

export interface WavConcatItem {
  path: string;
  pauseAfterMs?: number;
}

export interface WavConcatResult {
  audioPath: string;
  durationMs: number;
  mimeType: "audio/wav";
}

/**
 * Generate raw silent PCM bytes for the specified duration and audio format.
 */
export function generateSilencePcm(
  durationMs: number,
  sampleRate: number,
  channels: number,
  bitsPerSample: number,
): Buffer {
  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    sampleRate <= 0 ||
    channels <= 0 ||
    bitsPerSample <= 0
  ) {
    return Buffer.alloc(0);
  }
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8));
  const frameCount = Math.round((durationMs / 1000) * sampleRate);
  if (frameCount <= 0) return Buffer.alloc(0);
  const byteLength = frameCount * channels * bytesPerSample;
  const buf = Buffer.alloc(byteLength);
  if (bitsPerSample === 8) {
    buf.fill(0x80);
  }
  return buf;
}

/**
 * Wrap raw uncompressed PCM bytes in a valid 44-byte RIFF/WAVE header.
 */
export function buildWavBuffer(pcmData: Buffer, format: WavFormat): Buffer {
  const { sampleRate, numChannels, bitsPerSample } = format;
  const bytesPerSample = Math.floor(bitsPerSample / 8);
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmData.length;
  const riffSize = 36 + dataSize;

  const out = Buffer.allocUnsafe(44 + dataSize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(riffSize >>> 0, 4);
  out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii");
  out.writeUInt32LE(16, 16); // PCM fmt chunk size
  out.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  out.writeUInt16LE(numChannels, 22);
  out.writeUInt32LE(sampleRate >>> 0, 24);
  out.writeUInt32LE(byteRate >>> 0, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(bitsPerSample, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(dataSize >>> 0, 40);
  pcmData.copy(out, 44);
  return out;
}

/**
 * Parse a WAV buffer (repairing streamed placeholder headers via `fixWavHeader`)
 * into its format metadata and raw PCM payload.
 */
export function parseWavFile(buf: Buffer): ParsedWav | null {
  if (buf.length < 12) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }

  const fixed = fixWavHeader(buf);
  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let pcmData: Buffer | null = null;

  while (offset + 8 <= fixed.length) {
    const chunkId = fixed.toString("ascii", offset, offset + 4);
    const chunkSize = fixed.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (chunkId === "fmt " && payloadStart + 16 <= fixed.length) {
      audioFormat = fixed.readUInt16LE(payloadStart);
      numChannels = fixed.readUInt16LE(payloadStart + 2);
      sampleRate = fixed.readUInt32LE(payloadStart + 4);
      bitsPerSample = fixed.readUInt16LE(payloadStart + 14);
      hasFmt = true;
    } else if (chunkId === "data") {
      const remaining = Math.max(0, fixed.length - payloadStart);
      const effectiveSize =
        chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > remaining
          ? remaining
          : chunkSize;
      pcmData = fixed.subarray(payloadStart, payloadStart + effectiveSize);
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    const nextOffset = payloadStart + paddedSize;
    if (nextOffset <= offset || nextOffset > fixed.length) break;
    offset = nextOffset;
  }

  if (!hasFmt || pcmData === null || sampleRate <= 0 || numChannels <= 0 || bitsPerSample <= 0) {
    return null;
  }

  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    audioFormat,
    pcmData,
  };
}

function clampInt16(value: number): number {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return Math.round(value);
}

/**
 * Convert 16-bit signed LE PCM between channel layouts (e.g. mono <-> stereo).
 */
function convertChannelsPcm16(pcm: Buffer, srcChannels: number, dstChannels: number): Buffer {
  if (srcChannels === dstChannels) return pcm;
  const srcFrameBytes = srcChannels * 2;
  const frameCount = Math.floor(pcm.length / srcFrameBytes);
  if (frameCount === 0) return Buffer.alloc(0);

  const out = Buffer.allocUnsafe(frameCount * dstChannels * 2);
  if (srcChannels === 1) {
    // Upmix mono -> N channels by duplicating sample across every channel.
    for (let f = 0; f < frameCount; f++) {
      const sample = pcm.readInt16LE(f * 2);
      const dstBase = f * dstChannels * 2;
      for (let ch = 0; ch < dstChannels; ch++) {
        out.writeInt16LE(sample, dstBase + ch * 2);
      }
    }
    return out;
  }

  if (dstChannels === 1) {
    // Downmix N channels -> mono by averaging all channels per frame.
    for (let f = 0; f < frameCount; f++) {
      const srcBase = f * srcFrameBytes;
      let sum = 0;
      for (let ch = 0; ch < srcChannels; ch++) {
        sum += pcm.readInt16LE(srcBase + ch * 2);
      }
      out.writeInt16LE(clampInt16(sum / srcChannels), f * 2);
    }
    return out;
  }

  // General M -> N mapping: copy overlapping channels and zero-fill any extras.
  const copyChannels = Math.min(srcChannels, dstChannels);
  for (let f = 0; f < frameCount; f++) {
    const srcBase = f * srcFrameBytes;
    const dstBase = f * dstChannels * 2;
    for (let ch = 0; ch < copyChannels; ch++) {
      out.writeInt16LE(pcm.readInt16LE(srcBase + ch * 2), dstBase + ch * 2);
    }
    for (let ch = copyChannels; ch < dstChannels; ch++) {
      out.writeInt16LE(0, dstBase + ch * 2);
    }
  }
  return out;
}

/**
 * Linear-interpolation resampler for 16-bit signed LE PCM.
 */
function resamplePcm16(
  pcm: Buffer,
  channels: number,
  srcSampleRate: number,
  dstSampleRate: number,
): Buffer {
  if (srcSampleRate === dstSampleRate) return pcm;
  const frameBytes = channels * 2;
  const srcFrames = Math.floor(pcm.length / frameBytes);
  if (srcFrames === 0) return Buffer.alloc(0);

  const dstFrames = Math.max(1, Math.round((srcFrames * dstSampleRate) / srcSampleRate));
  const out = Buffer.allocUnsafe(dstFrames * frameBytes);
  const ratio = srcSampleRate / dstSampleRate;

  for (let i = 0; i < dstFrames; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.min(Math.floor(srcPos), srcFrames - 1);
    const idx1 = Math.min(idx0 + 1, srcFrames - 1);
    const frac = srcPos - idx0;

    const base0 = idx0 * frameBytes;
    const base1 = idx1 * frameBytes;
    const dstBase = i * frameBytes;

    for (let ch = 0; ch < channels; ch++) {
      const chOffset = ch * 2;
      const s0 = pcm.readInt16LE(base0 + chOffset);
      const s1 = pcm.readInt16LE(base1 + chOffset);
      const interpolated = s0 + (s1 - s0) * frac;
      out.writeInt16LE(clampInt16(interpolated), dstBase + chOffset);
    }
  }

  return out;
}

/**
 * Concatenate one or more uncompressed 16-bit PCM WAV files with optional silence pauses
 * into a single WAV file. Automatically converts channels and resamples linearly in pure
 * TypeScript when input sample rates or channel counts differ.
 */
export async function concatWavFiles(
  items: WavConcatItem[],
  outputPath: string,
): Promise<WavConcatResult> {
  if (items.length === 0) {
    throw new Error("concatWavFiles requires at least one input item");
  }

  const parsedItems: Array<{ wav: ParsedWav; pauseAfterMs?: number }> = [];
  for (const item of items) {
    const raw = await readFile(item.path);
    const wav = parseWavFile(raw);
    if (!wav) {
      throw new Error(`Invalid WAV file: ${item.path}`);
    }
    if (wav.audioFormat !== 1 || wav.bitsPerSample !== 16) {
      throw new Error(
        `Unsupported WAV encoding in ${item.path} (format=${wav.audioFormat}, bitsPerSample=${wav.bitsPerSample}); expected 16-bit uncompressed PCM`,
      );
    }
    parsedItems.push({ wav, pauseAfterMs: item.pauseAfterMs });
  }

  let targetSampleRate = 0;
  let targetChannels = 0;
  for (const { wav } of parsedItems) {
    if (wav.sampleRate > targetSampleRate) targetSampleRate = wav.sampleRate;
    if (wav.numChannels > targetChannels) targetChannels = wav.numChannels;
  }

  const targetFormat: WavFormat = {
    sampleRate: targetSampleRate,
    numChannels: targetChannels,
    bitsPerSample: 16,
  };

  const pcmChunks: Buffer[] = [];
  let totalPcmBytes = 0;

  for (const { wav, pauseAfterMs } of parsedItems) {
    let pcm = wav.pcmData;
    if (wav.numChannels !== targetFormat.numChannels) {
      pcm = convertChannelsPcm16(pcm, wav.numChannels, targetFormat.numChannels);
    }
    if (wav.sampleRate !== targetFormat.sampleRate) {
      pcm = resamplePcm16(pcm, targetFormat.numChannels, wav.sampleRate, targetFormat.sampleRate);
    }
    pcmChunks.push(pcm);
    totalPcmBytes += pcm.length;

    if (pauseAfterMs && pauseAfterMs > 0) {
      const silence = generateSilencePcm(
        pauseAfterMs,
        targetFormat.sampleRate,
        targetFormat.numChannels,
        targetFormat.bitsPerSample,
      );
      if (silence.length > 0) {
        pcmChunks.push(silence);
        totalPcmBytes += silence.length;
      }
    }
  }

  const mergedPcm = Buffer.concat(pcmChunks, totalPcmBytes);
  const wavBuf = buildWavBuffer(mergedPcm, targetFormat);

  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, wavBuf);

  const byteRate =
    targetFormat.sampleRate * targetFormat.numChannels * (targetFormat.bitsPerSample / 8);
  const durationMs = byteRate > 0 ? Math.round((totalPcmBytes / byteRate) * 1000) : 0;

  return {
    audioPath: outputPath,
    durationMs,
    mimeType: "audio/wav",
  };
}
