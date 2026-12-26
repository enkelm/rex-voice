import type { IdOf } from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { voicePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

export const VOICE_SWITCHES = ["voice-reply"] as const;

export const VoiceToolsKind = voicePlugin.thing("tools", toolSwitches(VOICE_SWITCHES, "Rex Voice"));

export type VoiceToolsId = IdOf<typeof VoiceToolsKind>;

/** Route prefix on the Pi Roam server that proxies clip audio and playback pages from rex-voice. */
export const VOICE_CLIPS_ROUTE = voicePlugin.route("clips");

/** Same-origin audio URL on Pi Roam for a synthesized rex-voice clip. */
export function voiceClipAudioPath(clipId: string): string {
	return `${VOICE_CLIPS_ROUTE}/${encodeURIComponent(clipId)}/audio`;
}

/** Same-origin inline audio player page URL on Pi Roam for a synthesized rex-voice clip. */
export function voiceClipPlayerPath(clipId: string): string {
	return `${VOICE_CLIPS_ROUTE}/${encodeURIComponent(clipId)}/player`;
}
