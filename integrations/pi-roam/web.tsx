import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, ForumIcon } from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { VOICE_SWITCHES, VoiceToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, VoiceToolsKind, {
		makeRow: CheckRow,
		title: messages.message("kindTitle"),
		icon: ForumIcon,
		switches: VOICE_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			"voice-reply": { label: messages.message("toolVoiceReply") },
		},
	});
});
