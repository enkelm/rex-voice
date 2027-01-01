import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AudioPlayerAdapter, AudioPlayOptions } from "../types.js";

const execFileAsync = promisify(execFile);

export interface AudioDeviceInfo {
  id: number;
  name: string;
  isDefault: boolean;
}

export interface AudioPlayerOptions {
  nativePlayerBin?: string;
  defaultDevice?: string;
  platform?: NodeJS.Platform;
  killGraceMs?: number;
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the compiled native macOS CoreAudio player binary (`bin/rex-voice-play`).
 */
export function resolveNativePlayerBin(configured?: string): string | undefined {
  if (configured?.trim()) {
    const candidate = resolve(configured.trim());
    if (existsSync(candidate)) return candidate;
  }
  const candidates = [
    resolve(MODULE_DIR, "../../bin/rex-voice-play"),
    resolve(process.cwd(), "bin/rex-voice-play"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * List available CoreAudio output devices via `bin/rex-voice-play --list-devices`.
 * Returns an empty array on non-macOS platforms or when the native binary is unavailable.
 */
export async function listAudioDevices(nativePlayerBin?: string): Promise<AudioDeviceInfo[]> {
  const bin = resolveNativePlayerBin(nativePlayerBin);
  if (!bin) return [];
  try {
    const { stdout } = await execFileAsync(bin, ["--list-devices"], {
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    const parsed = JSON.parse(stdout) as unknown;
    if (!Array.isArray(parsed)) return [];
    const devices: AudioDeviceInfo[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "number" &&
        typeof (item as Record<string, unknown>).name === "string"
      ) {
        devices.push({
          id: (item as { id: number }).id,
          name: (item as { name: string }).name,
          isDefault: Boolean((item as { isDefault?: unknown }).isDefault),
        });
      }
    }
    return devices;
  } catch {
    return [];
  }
}

/**
 * Patch RIFF and `data` chunk sizes in a WAV buffer whose header was written by an
 * unseekable streaming writer (e.g., Pocket TTS StreamingWAVWriter sets nframes=1e9).
 */
export function fixWavHeader(input: Buffer): Buffer {
  if (input.length < 44) return input;
  if (input.toString("ascii", 0, 4) !== "RIFF" || input.toString("ascii", 8, 12) !== "WAVE") {
    return input;
  }

  let offset = 12;
  let dataChunkSizeOffset = -1;
  let dataPayloadOffset = -1;

  while (offset + 8 <= input.length) {
    const chunkId = input.toString("ascii", offset, offset + 4);
    const chunkSize = input.readUInt32LE(offset + 4);
    if (chunkId === "data") {
      dataChunkSizeOffset = offset + 4;
      dataPayloadOffset = offset + 8;
      break;
    }
    const paddedSize = chunkSize + (chunkSize % 2);
    if (paddedSize === 0 && chunkSize === 0 && offset + 8 >= input.length) break;
    const nextOffset = offset + 8 + paddedSize;
    if (nextOffset <= offset || nextOffset > input.length) break;
    offset = nextOffset;
  }

  if (dataChunkSizeOffset < 0 || dataPayloadOffset < 0) return input;

  const expectedRiffSize = Math.max(0, input.length - 8);
  const expectedDataSize = Math.max(0, input.length - dataPayloadOffset);
  const declaredRiffSize = input.readUInt32LE(4);
  const declaredDataSize = input.readUInt32LE(dataChunkSizeOffset);

  if (
    declaredRiffSize === expectedRiffSize &&
    declaredDataSize <= expectedDataSize &&
    declaredDataSize > 0
  ) {
    return input;
  }

  const patched = Buffer.from(input);
  patched.writeUInt32LE(expectedRiffSize >>> 0, 4);
  patched.writeUInt32LE(expectedDataSize >>> 0, dataChunkSizeOffset);
  return patched;
}

/**
 * Parse audio duration in milliseconds directly from a WAV buffer / header.
 * Returns undefined if the buffer is not a valid WAV header.
 */
export function parseWavDurationMs(buffer: Buffer, totalFileSize?: number): number | undefined {
  if (buffer.length < 12) return undefined;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return undefined;
  }

  const fileSize = totalFileSize ?? buffer.length;
  let offset = 12;
  let byteRate = 0;
  let sampleRate = 0;
  let numChannels = 0;
  let bitsPerSample = 0;
  let dataBytes: number | undefined;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    if (chunkId === "fmt " && payloadStart + 16 <= buffer.length) {
      numChannels = buffer.readUInt16LE(payloadStart + 2);
      sampleRate = buffer.readUInt32LE(payloadStart + 4);
      byteRate = buffer.readUInt32LE(payloadStart + 8);
      bitsPerSample = buffer.readUInt16LE(payloadStart + 14);
    } else if (chunkId === "data") {
      const remainingFileBytes = Math.max(0, fileSize - payloadStart);
      if (chunkSize === 0 || chunkSize === 0xffffffff || chunkSize > remainingFileBytes) {
        dataBytes = remainingFileBytes;
      } else {
        dataBytes = chunkSize;
      }
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    const nextOffset = payloadStart + paddedSize;
    if (nextOffset <= offset || nextOffset > buffer.length) break;
    offset = nextOffset;
  }

  const effectiveByteRate =
    byteRate > 0 ? byteRate : sampleRate * numChannels * (bitsPerSample / 8);

  if (dataBytes === undefined || effectiveByteRate <= 0) {
    return undefined;
  }
  return Math.round((dataBytes / effectiveByteRate) * 1000);
}

/**
 * Probe audio duration in milliseconds.
 * Parses WAV headers in pure TypeScript (zero subprocess overhead), falling back
 * to `afinfo` (macOS) or `ffprobe` for non-WAV formats (.aiff, .m4a, .mp3, etc.).
 */
export async function probeAudioDurationMs(filePath: string): Promise<number> {
  try {
    const st = await stat(filePath);
    if (st.size === 0) return 0;

    // Read up to 64 KiB for WAV header/chunks (handles metadata chunks before `data`).
    const readLen = Math.min(st.size, 65536);
    const fh = await open(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, 0);
      const wavMs = parseWavDurationMs(buf.subarray(0, bytesRead), st.size);
      if (wavMs !== undefined) return wavMs;
    } finally {
      await fh.close();
    }
  } catch {
    return 0;
  }

  // Non-WAV fallback: afinfo on macOS, then ffprobe cross-platform.
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/afinfo", [filePath], {
        timeout: 3000,
      });
      const match = stdout.match(/estimated duration:\s*([0-9]+(?:\.[0-9]+)?)\s*sec/i);
      if (match?.[1]) {
        const secs = Number.parseFloat(match[1]);
        if (Number.isFinite(secs) && secs >= 0) {
          return Math.round(secs * 1000);
        }
      }
    } catch {
      // Fall through to ffprobe.
    }
  }

  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { timeout: 3000 },
    );
    const secs = Number.parseFloat(stdout.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.round(secs * 1000);
    }
  } catch {
    // No probe tool available.
  }

  return 0;
}

export class AudioPlayer implements AudioPlayerAdapter {
  private readonly nativePlayerBin?: string;
  private readonly defaultDevice?: string;
  private readonly platform: NodeJS.Platform;
  private readonly killGraceMs: number;

  private activeChild: ChildProcess | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(opts: AudioPlayerOptions = {}) {
    this.nativePlayerBin = opts.nativePlayerBin;
    this.defaultDevice = opts.defaultDevice;
    this.platform = opts.platform ?? process.platform;
    this.killGraceMs = opts.killGraceMs ?? 750;
  }

  isPlaying(): boolean {
    return this.activeChild !== null && this.activeChild.exitCode === null;
  }

  stop(): void {
    const child = this.activeChild;
    if (!child) return;

    this.stopping = true;
    this.clearKillTimer();

    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already exited errors.
      }
      this.killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }, this.killGraceMs);
      this.killTimer.unref();
    }
  }

  async play(audioPath: string, opts?: AudioPlayOptions): Promise<void> {
    if (opts?.signal?.aborted) {
      return;
    }

    if (this.isPlaying()) {
      this.stop();
    }

    const device = opts?.device ?? this.defaultDevice;
    const { command, args } = this.resolveCommand(audioPath, device, opts?.duckLevel);

    return new Promise<void>((resolvePromise, rejectPromise) => {
      if (opts?.signal?.aborted) {
        resolvePromise();
        return;
      }

      const child = spawn(command, args, {
        stdio: ["ignore", "ignore", "pipe"],
      });

      this.activeChild = child;
      this.stopping = false;

      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < 4096) {
          stderr += chunk.toString("utf8");
        }
      });

      let settled = false;
      const onAbort = () => {
        this.stop();
      };

      const cleanup = () => {
        opts?.signal?.removeEventListener("abort", onAbort);
        if (this.activeChild === child) {
          this.activeChild = null;
          this.clearKillTimer();
        }
      };

      opts?.signal?.addEventListener("abort", onAbort, { once: true });

      child.once("error", (err) => {
        const wasStopping = this.stopping;
        cleanup();
        if (settled) return;
        settled = true;
        if (wasStopping || opts?.signal?.aborted) {
          resolvePromise();
        } else {
          rejectPromise(err);
        }
      });

      child.once("close", (code, signal) => {
        const wasStopping = this.stopping;
        cleanup();
        if (settled) return;
        settled = true;

        if (wasStopping || opts?.signal?.aborted || code === 0) {
          resolvePromise();
          return;
        }
        const detail = stderr.trim() || `exit code ${code ?? "null"} (signal ${signal ?? "none"})`;
        rejectPromise(new Error(`Audio playback failed (${command}): ${detail}`));
      });
    });
  }

  private resolveCommand(
    audioPath: string,
    device?: string,
    duckLevel?: number,
  ): { command: string; args: string[] } {
    const nativeBin =
      this.platform === "darwin" ? resolveNativePlayerBin(this.nativePlayerBin) : undefined;
    if (nativeBin) {
      const args: string[] = [];
      if (device) {
        args.push("--device", device);
      }
      if (
        typeof duckLevel === "number" &&
        Number.isFinite(duckLevel) &&
        duckLevel >= 0 &&
        duckLevel < 1
      ) {
        args.push("--duck", duckLevel.toFixed(2));
      }
      args.push(audioPath);
      return { command: nativeBin, args };
    }
    if (this.platform === "darwin") {
      return { command: "/usr/bin/afplay", args: [audioPath] };
    }
    return {
      command: "ffplay",
      args: ["-nodisp", "-autoexit", "-loglevel", "quiet", audioPath],
    };
  }

  private clearKillTimer(): void {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
  }
}
