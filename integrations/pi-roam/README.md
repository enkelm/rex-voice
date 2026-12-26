# Rex Voice

Synthesize spoken voice replies via the local [`rex-voice`](../../) daemon and stream clip audio directly through Pi Roam's authenticated HTTP server so desktop and mobile browsers (including over Tailscale) can play clips even when `rex-voice` only listens on `127.0.0.1:47821`.

## Tool

`rex__voice__tools__voice_reply({ text, voice? })`

- Calls `POST ${REX_VOICE_URL:-http://127.0.0.1:47821}/speak` with `{ text, voice?, autoplay: false, source: "http", agent: "pi-roam" }`.
- Returns `{ id, audioUrl, playerUrl, durationMs, text }` along with a Markdown playback link.

## Authenticated Audio Proxy Routes

Mounted on the Pi Roam server (requires normal Pi Roam sign-in):

- `GET /x/rex.voice/clips/:clipId/audio` — Range-capable byte proxy (`206 Partial Content`) to `rex-voice`'s `/clips/:id/audio`.
- `GET /x/rex.voice/clips/:clipId/player` — Lightweight HTML5 `<audio controls>` player page (sets `navigator.audioSession.type = "transient"` for iOS Safari).

## Configuration

Set `REX_VOICE_URL` if your `rex-voice` daemon runs on a non-default address (defaults to `http://127.0.0.1:47821`).

## Install / Enable

Install the plugin folder into your running Pi Roam instance (pass `--pi <name>` if not using the default Pi):

```sh
pi-roam plugin install /path/to/rex-voice/integrations/pi-roam --yes
```

Verify the plugin manifest and facet exports without touching a running Pi:

```sh
pi-roam plugin check /path/to/rex-voice/integrations/pi-roam
```
