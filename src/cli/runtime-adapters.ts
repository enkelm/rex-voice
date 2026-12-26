import { AudioPlayer } from "../audio/player.js";
import { RexProbe } from "../audio/rex-probe.js";
import { NtfyNotifier } from "../notify/ntfy.js";
import { TtsManager } from "../tts/manager.js";
import type {
  AudioPlayerAdapter,
  NotifierAdapter,
  RexProbeAdapter,
  RexVoiceConfig,
  TtsAdapter,
} from "../types.js";

export interface RuntimeAdapters {
  tts: TtsAdapter;
  player: AudioPlayerAdapter;
  rexProbe: RexProbeAdapter;
  notifier: NotifierAdapter;
}

export function createRuntimeAdapters(config: RexVoiceConfig): RuntimeAdapters {
  return {
    tts: new TtsManager(config.tts),
    player: new AudioPlayer({
      nativePlayerBin: config.audio.nativePlayerBin,
      defaultDevice: config.audio.preferDevice,
    }),
    rexProbe: new RexProbe(),
    notifier: new NtfyNotifier(config.ntfy),
  };
}
