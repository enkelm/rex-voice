import { agentTool, defineFacet, described, num, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { defineTool, switchedTools, switchesTools } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	VOICE_SWITCHES,
	VoiceToolsKind,
	voiceClipAudioPath,
	voiceClipPlayerPath,
} from "./contract.ts";

const VOICE_REPLY_TOOL = agentTool(VoiceToolsKind.name, "voice-reply");
const DEFAULT_REX_VOICE_URL = "http://127.0.0.1:47821";
const SPEAK_TIMEOUT_MS = 30_000;

const VoiceReplyResult = obj({
	id: described(str(), "Synthesized rex-voice clip ID."),
	audioUrl: described(
		str(),
		"Same-origin Pi Roam proxy path for the clip audio (works on desktop and mobile over Tailscale).",
	),
	playerUrl: described(
		str(),
		"Same-origin Pi Roam HTML5 audio player page path for one-tap playback on mobile or desktop.",
	),
	durationMs: described(num(), "Synthesized audio duration in milliseconds (0 when unavailable)."),
	text: described(str(), "Spoken text stored on the clip."),
});

const DESCRIPTION = "Synthesize spoken voice replies via the local rex-voice daemon.";

const INSTRUCTIONS =
	"Call voice_reply({ text, voice? }) when the user asks for a spoken/audio reply or voice summary. " +
	"Include a Markdown link to `result.playerUrl` (or `result.audioUrl`) in your response so the user can play it from Pi Roam on desktop or mobile.";

interface DaemonSpeakResponse {
	readonly clip?: {
		readonly id?: unknown;
		readonly text?: unknown;
		readonly durationMs?: unknown;
		readonly status?: unknown;
	};
	readonly audioUrl?: unknown;
	readonly error?: unknown;
}

function rexVoiceBaseUrl(): string {
	const raw = process.env.REX_VOICE_URL?.trim();
	return (raw && raw.length > 0 ? raw : DEFAULT_REX_VOICE_URL).replace(/\/+$/, "");
}

function voiceReplyTool() {
	return defineTool({
		name: VOICE_REPLY_TOOL,
		description:
			"Synthesize a spoken voice clip with rex-voice without host autoplay and return same-origin Pi Roam playback URLs (`{ id, audioUrl, playerUrl, durationMs, text }`).",
		parameters: obj({
			text: described(str({ min: 1 }), "Concise text to synthesize as speech."),
			voice: opt(described(str({ min: 1 }), "Optional voice preset override (e.g. alba, marius, fantine).")),
		}),
		structuredOutputSchema: VoiceReplyResult,
		replay: "safe",
		execute: async ({ text, voice }, _api, context) => {
			const baseUrl = rexVoiceBaseUrl();
			const timeout = AbortSignal.timeout(SPEAK_TIMEOUT_MS);
			const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, timeout]) : timeout;

			const res = await fetch(`${baseUrl}/speak`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					text,
					...(voice ? { voice } : {}),
					autoplay: false,
					source: "http",
					agent: "pi-roam",
				}),
				signal,
			});

			const parsed = (await res.json().catch(() => ({}))) as DaemonSpeakResponse;
			if (!res.ok) {
				const reason = typeof parsed.error === "string" ? parsed.error : `HTTP ${res.status}`;
				throw new Error(`rex-voice /speak failed: ${reason}`);
			}

			const clip = parsed.clip;
			const id = typeof clip?.id === "string" && clip.id.length > 0 ? clip.id : "";
			if (!id) {
				throw new Error("rex-voice /speak returned no clip id");
			}

			const spokenText = typeof clip?.text === "string" && clip.text.length > 0 ? clip.text : text;
			const durationMs =
				typeof clip?.durationMs === "number" && Number.isFinite(clip.durationMs)
					? clip.durationMs
					: 0;
			const audioUrl = voiceClipAudioPath(id);
			const playerUrl = voiceClipPlayerPath(id);

			const value = {
				id,
				audioUrl,
				playerUrl,
				durationMs,
				text: spokenText,
			};

			const durationLabel = durationMs > 0 ? ` (${(durationMs / 1000).toFixed(1)}s)` : "";
			const markdown = [
				`Voice reply ready${durationLabel}: [Play voice reply](${playerUrl}) · [Direct audio](${audioUrl})`,
				"",
				`> ${spokenText}`,
			].join("\n");

			return {
				output: [{ type: "text" as const, text: markdown }],
				structuredOutput: value,
			};
		},
	});
}

export default defineFacet((_host, self) => {
	switchedTools(self, VoiceToolsKind, [voiceReplyTool()]);
	switchesTools(self, VoiceToolsKind, {
		description: DESCRIPTION,
		instructions: INSTRUCTIONS,
		names: VOICE_SWITCHES,
		seed: "Rex Voice",
	});
});
