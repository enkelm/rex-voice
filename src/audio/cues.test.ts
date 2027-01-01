import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CUE_NAMES, generateCueWav, isValidCueName, resolveCueAudioPath } from "./cues.js";
import { parseWavDurationMs } from "./player.js";
import { parseWavFile } from "./wav.js";

describe("audio cues", () => {
  it("validates cue names accurately", () => {
    for (const cue of CUE_NAMES) {
      assert.equal(isValidCueName(cue), true);
    }
    assert.equal(isValidCueName("unknown"), false);
    assert.equal(isValidCueName(""), false);
    assert.equal(isValidCueName(null), false);
    assert.equal(isValidCueName(123), false);
  });

  it("generates valid subtle 24 kHz mono 16-bit WAV buffers for every cue", () => {
    for (const cue of CUE_NAMES) {
      const wav = generateCueWav(cue);
      assert.equal(wav.toString("ascii", 0, 4), "RIFF", `${cue} missing RIFF`);
      assert.equal(wav.toString("ascii", 8, 12), "WAVE", `${cue} missing WAVE`);

      const durationMs = parseWavDurationMs(wav);
      assert.ok(durationMs !== undefined && durationMs >= 150 && durationMs <= 350,
        `${cue} duration ${durationMs}ms out of 150-350ms range`);

      const parsed = parseWavFile(wav);
      assert.ok(parsed, `${cue} failed to parse`);
      assert.equal(parsed.audioFormat, 1);
      assert.equal(parsed.sampleRate, 24_000);
      assert.equal(parsed.numChannels, 1);
      assert.equal(parsed.bitsPerSample, 16);

      // Peak amplitude should be audible but subtle (~0.22-0.28)
      let maxSample = 0;
      for (let i = 0; i + 2 <= parsed.pcmData.length; i += 2) {
        const v = Math.abs(parsed.pcmData.readInt16LE(i));
        if (v > maxSample) maxSample = v;
      }
      const peak = maxSample / 32767;
      assert.ok(peak >= 0.2 && peak <= 0.3, `${cue} peak ${peak.toFixed(3)} out of subtle range`);
    }
  });

  it("caches generated cues on disk and respects .custom.wav overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rex-voice-cues-"));
    try {
      const firstPath = resolveCueAudioPath("success", dir);
      assert.equal(firstPath, join(dir, "cues", "success.wav"));
      const generated = await readFile(firstPath);
      assert.equal(generated.toString("ascii", 0, 4), "RIFF");

      // Replace cached file with sentinel bytes to prove subsequent call reuses cache without overwriting
      const sentinel = Buffer.from("cached-sentinel");
      await writeFile(firstPath, sentinel);
      const secondPath = resolveCueAudioPath("success", dir);
      assert.equal(secondPath, firstPath);
      assert.deepEqual(await readFile(secondPath), sentinel);

      // Custom override takes precedence over generated/cached cue
      const customPath = join(dir, "cues", "success.custom.wav");
      const customContent = generateCueWav("done");
      await writeFile(customPath, customContent);

      const resolvedCustom = resolveCueAudioPath("success", dir);
      assert.equal(resolvedCustom, customPath);
      assert.deepEqual(await readFile(resolvedCustom), customContent);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
