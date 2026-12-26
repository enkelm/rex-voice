import { type Ctx, contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { Http, type HttpRequest, type HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import {
	VOICE_CLIPS_ROUTE,
	VOICE_SWITCHES,
	VoiceToolsKind,
	voiceClipAudioPath,
} from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

const DEFAULT_REX_VOICE_URL = "http://127.0.0.1:47821";
const CLIP_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PROXY_TIMEOUT_MS = 10_000;

const VoiceSwitches = voicePlugin.thingValue(
	VoiceToolsKind,
	"switches",
	switchesValue(VOICE_SWITCHES),
);

function rexVoiceBaseUrl(): string {
	const raw = process.env.REX_VOICE_URL?.trim();
	return (raw && raw.length > 0 ? raw : DEFAULT_REX_VOICE_URL).replace(/\/+$/, "");
}

function requestSignal(ctx: Ctx): AbortSignal {
	const timeout = AbortSignal.timeout(PROXY_TIMEOUT_MS);
	return ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
}

function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

async function proxyClipAudio(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const clipId = request.params.clipId ?? "";
	if (!CLIP_ID_PATTERN.test(clipId)) {
		return { kind: "error", status: 400, message: "Invalid clip id" };
	}

	const upstreamUrl = `${rexVoiceBaseUrl()}/clips/${encodeURIComponent(clipId)}/audio`;
	let headRes: Response;
	try {
		headRes = await fetch(upstreamUrl, {
			method: "HEAD",
			signal: requestSignal(ctx),
		});
	} catch {
		return { kind: "error", status: 502, message: "rex-voice daemon is unreachable" };
	}

	if (headRes.status === 404) {
		return { kind: "error", status: 404, message: "Voice clip not found" };
	}
	if (!headRes.ok) {
		return { kind: "error", status: 502, message: `rex-voice returned HTTP ${headRes.status}` };
	}

	const mime = headRes.headers.get("content-type")?.split(";")[0]?.trim() || "audio/wav";
	const rawLength = headRes.headers.get("content-length");
	const parsedSize = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
	const size = parsedSize !== undefined && Number.isSafeInteger(parsedSize) ? parsedSize : undefined;

	return {
		kind: "bytes",
		mime,
		size,
		inline: true,
		ranges: size !== undefined,
		headers: {
			"Cache-Control": "private, max-age=3600",
		},
		read: async (offset, length, readCtx) => {
			if (size !== undefined && (offset >= size || length <= 0)) {
				return new Uint8Array(0);
			}

			const headers: Record<string, string> = {};
			let end = offset + length - 1;
			if (size !== undefined) {
				end = Math.min(size - 1, end);
				headers.Range = `bytes=${offset}-${end}`;
			}

			const res = await fetch(upstreamUrl, {
				method: "GET",
				headers,
				signal: requestSignal(readCtx),
			});
			if (!res.ok && res.status !== 206) {
				throw new Error(`rex-voice clip read failed with HTTP ${res.status}`);
			}

			const buf = new Uint8Array(await res.arrayBuffer());
			if (res.status === 200 && size !== undefined) {
				return buf.subarray(offset, Math.min(buf.byteLength, end + 1));
			}
			return buf;
		},
	};
}

async function renderClipPlayer(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	const clipId = request.params.clipId ?? "";
	if (!CLIP_ID_PATTERN.test(clipId)) {
		return { kind: "error", status: 400, message: "Invalid clip id" };
	}

	let clipText = "";
	let clipMeta = `Clip ${clipId}`;
	try {
		const metaRes = await fetch(`${rexVoiceBaseUrl()}/clips/${encodeURIComponent(clipId)}`, {
			signal: requestSignal(ctx),
		});
		if (metaRes.status === 404) {
			return { kind: "error", status: 404, message: "Voice clip not found" };
		}
		if (metaRes.ok) {
			const data = (await metaRes.json()) as {
				clip?: { text?: unknown; agent?: unknown; durationMs?: unknown };
			};
			if (typeof data.clip?.text === "string") clipText = data.clip.text;
			const agent = typeof data.clip?.agent === "string" ? data.clip.agent : "rex-voice";
			const dur =
				typeof data.clip?.durationMs === "number" && data.clip.durationMs > 0
					? ` · ${(data.clip.durationMs / 1000).toFixed(1)}s`
					: "";
			clipMeta = `${agent}${dur}`;
		}
	} catch {
		// Fall back to rendering the audio player even if metadata lookup failed.
	}

	const audioPath = voiceClipAudioPath(clipId);
	const body = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <title>Rex Voice · ${escapeHtml(clipId)}</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      margin: 0;
      padding: 24px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif;
      max-width: 640px;
      margin-inline: auto;
      line-height: 1.5;
    }
    .meta { opacity: 0.7; font-size: 13px; margin-bottom: 8px; }
    .text { white-space: pre-wrap; margin: 0 0 16px; font-size: 15px; }
    audio { width: 100%; }
  </style>
</head>
<body>
  <div class="meta">${escapeHtml(clipMeta)}</div>
  ${clipText ? `<p class="text">${escapeHtml(clipText)}</p>` : ""}
  <audio id="player" controls preload="metadata" src="${escapeHtml(audioPath)}"></audio>
  <script nonce="${escapeHtml(request.nonce)}">
    try {
      if ("audioSession" in navigator && navigator.audioSession) {
        navigator.audioSession.type = "transient";
      }
    } catch (_) {}
  </script>
</body>
</html>`;

	return { kind: "html", body };
}

export default defineFacet((host) => {
	serveToolSwitches(host, VoiceToolsKind, VOICE_SWITCHES, VoiceSwitches);
	contribute(host, voicePlugin.id("audio-proxy"), (self) => {
		self.contribute(Http, {
			csp: { "media-src": ["'self'"] },
			routes: {
				[`GET ${VOICE_CLIPS_ROUTE}/:clipId/audio`]: {
					handler: (request, ctx) => proxyClipAudio(request, ctx),
				},
				[`GET ${VOICE_CLIPS_ROUTE}/:clipId/player`]: {
					page: true,
					handler: (request, ctx) => renderClipPlayer(request, ctx),
				},
			},
		});
	});
});
