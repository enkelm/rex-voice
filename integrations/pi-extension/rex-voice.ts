/**
 * rex-voice extension for Pi.
 *
 * Listens for `agent_end` and non-blockingly pipes the assistant's final
 * text response to `rex-voice hook pi-stop` so spoken summaries stay
 * archived and playable without slowing down Pi turns.
 */

import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOOK_TIMEOUT_MS = 10_000;

function resolveRexVoiceBin(): string {
	const override = process.env.REX_VOICE_BIN?.trim();
	return override && override.length > 0 ? override : "rex-voice";
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			const trimmed = part.trim();
			if (trimmed) parts.push(trimmed);
			continue;
		}
		if (!part || typeof part !== "object") continue;
		const block = part as { type?: unknown; text?: unknown };
		if (block.type === "text" && typeof block.text === "string") {
			const trimmed = block.text.trim();
			if (trimmed) parts.push(trimmed);
		}
	}
	return parts.join("\n").trim();
}

function extractLastAssistantText(messages: readonly unknown[]): string {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const record = msg as { role?: unknown; content?: unknown };
		if (record.role !== "assistant") continue;
		const text = extractTextFromContent(record.content);
		if (text.length > 0) return text;
	}
	return "";
}

function dispatchPiStopHook(payload: Record<string, unknown>, cwd: string): void {
	try {
		const child = spawn(resolveRexVoiceBin(), ["hook", "pi-stop"], {
			cwd,
			stdio: ["pipe", "ignore", "ignore"],
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore kill errors.
			}
		}, HOOK_TIMEOUT_MS);
		timer.unref();

		const cleanup = () => clearTimeout(timer);
		child.once("error", cleanup);
		child.once("close", cleanup);
		child.unref();

		child.stdin?.on("error", () => {});
		child.stdin?.end(JSON.stringify(payload));
	} catch {
		// Never block or throw inside Pi's agent_end hook.
	}
}

export default function rexVoicePiExtension(pi: ExtensionAPI) {
	pi.on("agent_end", (event, ctx: ExtensionContext) => {
		const text = extractLastAssistantText(event.messages);
		if (!text) return;

		let sessionId: string | undefined;
		let transcriptPath: string | undefined;
		try {
			sessionId = ctx.sessionManager.getSessionId() || undefined;
		} catch {
			// Ignore unavailable session id.
		}
		try {
			transcriptPath = ctx.sessionManager.getSessionFile() || undefined;
		} catch {
			// Ignore unavailable session file.
		}

		dispatchPiStopHook(
			{
				...(sessionId ? { session_id: sessionId } : {}),
				...(transcriptPath ? { transcript_path: transcriptPath } : {}),
				...(ctx.cwd ? { cwd: ctx.cwd } : {}),
				last_assistant_message: text,
			},
			ctx.cwd,
		);
	});
}
