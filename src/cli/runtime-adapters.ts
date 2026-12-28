import { AudioPlayer } from "../audio/player.js";
import { DesktopPresenceProbe } from "../audio/presence.js";
import { RexProbe } from "../audio/rex-probe.js";
import { NtfyNotifier } from "../notify/ntfy.js";
import { TtsManager } from "../tts/manager.js";
import type {
  AudioPlayerAdapter,
  DesktopPresenceAdapter,
  NotifierAdapter,
  RexProbeAdapter,
  RexVoiceConfig,
  TtsAdapter,
} from "../types.js";

export interface RuntimeAdapters {
  tts: TtsAdapter;
  player: AudioPlayerAdapter;
  rexProbe: RexProbeAdapter;
  presenceProbe: DesktopPresenceAdapter;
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
    presenceProbe: new DesktopPresenceProbe({
      nativePlayerBin: config.audio.nativePlayerBin,
      idleThresholdSec: config.audio.desktopIdleThresholdSec ?? 300,
    }),
    notifier: new NtfyNotifier(config.ntfy),
  };
}
