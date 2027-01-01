import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AudioPlayer,
  fixWavHeader,
  listAudioDevices,
  parseWavDurationMs,
  probeAudioDurationMs,
  resolveNativePlayerBin,
} from "./player.js";

function createSilentWav(
  durationMs: number,
  sampleRate = 24_000,
  channels = 1,
  bitsPerSample = 16,
  overrideDataSize?: number,
): Buffer {
  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.round((sampleRate * durationMs) / 1000);
  const dataSize = numSamples * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE((overrideDataSize ?? dataSize) + 36, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byteRate
  buf.writeUInt16LE(channels * bytesPerSample, 32); // blockAlign
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(overrideDataSize ?? dataSize, 40);
  return buf;
}

test("parseWavDurationMs and probeAudioDurationMs compute exact WAV duration in pure TS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-player-test-"));
  try {
    const wavPath = join(dir, "tone-1250ms.wav");
    const wav = createSilentWav(1250, 24_000, 1, 16);
    await writeFile(wavPath, wav);

    assert.equal(parseWavDurationMs(wav), 1250);
    assert.equal(await probeAudioDurationMs(wavPath), 1250);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fixWavHeader repairs streamed WAV placeholder chunk sizes (2_000_000_000)", () => {
  const broken = createSilentWav(500, 24_000, 1, 16, 2_000_000_000);
  assert.equal(broken.readUInt32LE(40), 2_000_000_000);

  // Even before fixing, parseWavDurationMs clamps to actual file size.
  assert.equal(parseWavDurationMs(broken), 500);

  const fixed = fixWavHeader(broken);
  assert.equal(fixed.readUInt32LE(4), broken.length - 8);
  assert.equal(fixed.readUInt32LE(40), broken.length - 44);
  assert.equal(parseWavDurationMs(fixed), 500);
});

test("listAudioDevices returns CoreAudio output devices on macOS", async (t) => {
  if (process.platform !== "darwin" || !resolveNativePlayerBin()) {
    t.skip("Native macOS player binary not present");
    return;
  }
  const devices = await listAudioDevices();
  if (devices.length === 0) {
    t.skip("No CoreAudio output devices available in this environment");
    return;
  }
  assert.ok(
    devices.every((d) => typeof d.id === "number" && typeof d.name === "string" && d.name.length > 0),
    "Expected each device to include a numeric id and non-empty name",
  );
  assert.ok(
    devices.some((d) => d.isDefault),
    "Expected one default output device",
  );
});

test("AudioPlayer plays short silent WAV cleanly via native player", async (t) => {
  if (process.platform !== "darwin" || !resolveNativePlayerBin()) {
    t.skip("Native macOS player binary not present");
    return;
  }
  const devices = await listAudioDevices();
  if (devices.length === 0) {
    t.skip("No CoreAudio output devices available in this environment");
    return;
  }
  const preferredDevice = devices.find((d) => d.name === "Rex Speaker")?.name;
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-play-silent-"));
  try {
    const wavPath = join(dir, "short.wav");
    await writeFile(wavPath, createSilentWav(150));

    const player = new AudioPlayer();
    assert.equal(player.isPlaying(), false);
    await player.play(
      wavPath,
      preferredDevice ? { device: preferredDevice, duckLevel: 0.25 } : { duckLevel: 0.25 },
    );
    assert.equal(player.isPlaying(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AudioPlayer stop() and AbortSignal cleanly cancel active playback", async (t) => {
  if (process.platform !== "darwin" || !resolveNativePlayerBin()) {
    t.skip("Native macOS player binary not present");
    return;
  }
  const devices = await listAudioDevices();
  if (devices.length === 0) {
    t.skip("No CoreAudio output devices available in this environment");
    return;
  }
  const preferredDevice = devices.find((d) => d.name === "Rex Speaker")?.name;
  const dir = await mkdtemp(join(tmpdir(), "rex-voice-play-cancel-"));
  try {
    const wavPath = join(dir, "long-silent.wav");
    await writeFile(wavPath, createSilentWav(5000));

    // Test explicit stop()
    const player = new AudioPlayer();
    const start1 = Date.now();
    const p1 = player.play(wavPath, preferredDevice ? { device: preferredDevice } : undefined);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(player.isPlaying(), true);
    player.stop();
    await p1;
    assert.equal(player.isPlaying(), false);
    assert.ok(Date.now() - start1 < 2500, "Expected stop() to interrupt playback promptly");

    // Test AbortSignal cancellation
    const controller = new AbortController();
    const start2 = Date.now();
    const p2 = player.play(wavPath, {
      ...(preferredDevice ? { device: preferredDevice } : {}),
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(player.isPlaying(), true);
    controller.abort();
    await p2;
    assert.equal(player.isPlaying(), false);
    assert.ok(Date.now() - start2 < 2500, "Expected AbortSignal to interrupt playback promptly");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
