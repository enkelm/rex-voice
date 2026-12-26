import { voicePlugin } from "./plugin.ts";

export const messages = voicePlugin.messages({
	en: {
		kindTitle: "Rex Voice",
		toolsNote: "Agents can synthesize spoken voice replies via the local rex-voice daemon.",
		toolsHidden: "Disabled here: agents here and below get no voice reply tools.",
		toolVoiceReply: "Synthesize a spoken voice reply",
	},
});
