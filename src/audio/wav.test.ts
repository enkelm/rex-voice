import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parseWavDurationMs } from "./player.js";
import { buildWavBuffer, concatWavFiles, generateSilencePcm, parseWavFile } from "./wav.js";

function makeSineWav(opts: {
  durationMs: number;
  sampleRate: number;
  numChannels: number;
  freqHz?: number;
  amplitude?: number;
}): Buffer {
  const { durationMs, sampleRate, numChannels, freqHz = 440, amplitude = 0.5 } = opts;
  const frames = Math.round((durationMs / 1000) * sampleRate);
  const pcm = Buffer.allocUnsafe(frames * numChannels * 2);
  for (let i = 0; i < frames; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude * 32767,
    );
    for (let ch = 0; ch < numChannels; ch++) {
      pcm.writeInt16LE(sample, (i * numChannels + ch) * 2);
    }
  }
  return buildWavBuffer(pcm, { sampleRate, numChannels, bitsPerSample: 16 });
}

describe("wav helpers", () => {
  it("generates silence PCM and builds/parses valid WAV buffers", () => {
    const silence16 = generateSilencePcm(250, 24_000, 1, 16);
    assert.equal(silence16.length, 24_000 * 0.25 * 2);
    assert.equal(silence16.every((b) => b === 0), true);

    const silence8 = generateSilencePcm(100, 8_000, 1, 8);
    assert.equal(silence8.length, 800);
    assert.equal(silence8.every((b) => b === 0x80), true);

    assert.equal(generateSilencePcm(0, 24_000, 1, 16).length, 0);

    const wav = buildWavBuffer(silence16, { sampleRate: 24_000, numChannels: 1, bitsPerSample: 16 });
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.toString("ascii", 8, 12), "WAVE");
    assert.equal(parseWavDurationMs(wav), 250);

    const parsed = parseWavFile(wav);
    assert.ok(parsed);
    assert.equal(parsed.audioFormat, 1);
    assert.equal(parsed.sampleRate, 24_000);
    assert.equal(parsed.numChannels, 1);
    assert.equal(parsed.bitsPerSample, 16);
    assert.equal(parsed.pcmData.length, silence16.length);
  });

  it("parses streamed WAV files with placeholder RIFF/data sizes", () => {
    const wav = makeSineWav({ durationMs: 200, sampleRate: 24_000, numChannels: 1 });
    const streamed = Buffer.from(wav);
    streamed.writeUInt32LE(2_000_000_000, 4);
    streamed.writeUInt32LE(2_000_000_000, 40);

    const parsed = parseWavFile(streamed);
    assert.ok(parsed);
    assert.equal(parsed.sampleRate, 24_000);
    assert.equal(parsed.pcmData.length, 24_000 * 0.2 * 2);
  });

  it("concatenates same-format WAV files with silence pauses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rex-voice-wav-same-"));
    try {
      const p1 = join(dir, "part1.wav");
      const p2 = join(dir, "part2.wav");
      const outPath = join(dir, "nested", "merged.wav");

      await writeFile(p1, makeSineWav({ durationMs: 150, sampleRate: 24_000, numChannels: 1 }));
      await writeFile(p2, makeSineWav({ durationMs: 250, sampleRate: 24_000, numChannels: 1, freqHz: 660 }));

      const res = await concatWavFiles(
        [
          { path: p1, pauseAfterMs: 100 },
          { path: p2 },
        ],
        outPath,
      );

      assert.equal(res.audioPath, outPath);
      assert.equal(res.mimeType, "audio/wav");
      assert.equal(res.durationMs, 500);

      const mergedBuf = await readFile(outPath);
      assert.equal(parseWavDurationMs(mergedBuf), 500);

      const parsed = parseWavFile(mergedBuf);
      assert.ok(parsed);
      assert.equal(parsed.sampleRate, 24_000);
      assert.equal(parsed.numChannels, 1);

      // Middle 100ms region (samples 3600..6000) should be silent zeros.
      const pauseSlice = parsed.pcmData.subarray(3600 * 2, 6000 * 2);
      assert.equal(pauseSlice.every((b) => b === 0), true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resamples and upmixes mixed sample-rate and channel-count WAV inputs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rex-voice-wav-mixed-"));
    try {
      const cuePath = join(dir, "cue-24k-mono.wav");
      const ttsPath = join(dir, "tts-22k-stereo.wav");
      const outPath = join(dir, "mixed.wav");

      await writeFile(
        cuePath,
        makeSineWav({ durationMs: 200, sampleRate: 24_000, numChannels: 1, freqHz: 880 }),
      );
      await writeFile(
        ttsPath,
        makeSineWav({ durationMs: 300, sampleRate: 22_050, numChannels: 2, freqHz: 440 }),
      );

      const res = await concatWavFiles(
        [
          { path: cuePath, pauseAfterMs: 50 },
          { path: ttsPath },
        ],
        outPath,
      );

      assert.equal(res.mimeType, "audio/wav");
      // Expected total duration: 200 + 50 + 300 = 550ms (within 1ms rounding tolerance)
      assert.ok(Math.abs(res.durationMs - 550) <= 1, `expected ~550ms, got ${res.durationMs}`);

      const outBuf = await readFile(outPath);
      const parsed = parseWavFile(outBuf);
      assert.ok(parsed);
      assert.equal(parsed.sampleRate, 24_000);
      assert.equal(parsed.numChannels, 2);
      assert.equal(parsed.bitsPerSample, 16);
      assert.equal(parseWavDurationMs(outBuf), res.durationMs);

      // Verify upmixed mono section has identical L and R channels and non-zero signal.
      let nonZeroFrames = 0;
      for (let f = 0; f < 4800; f++) {
        const left: number = parsed.pcmData.readInt16LE(f * 4);
        const right: number = parsed.pcmData.readInt16LE(f * 4 + 2);
        assert.equal(left, right);
        if (left !== 0) nonZeroFrames++;
      }
      assert.ok(nonZeroFrames > 4000, "upmixed mono section should preserve audio signal");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
