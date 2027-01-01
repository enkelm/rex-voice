# Integrations

`rex-voice` integrates with coding agents via stdio MCP tools and deterministic `Stop` hooks, and with Rex via a Voice Inbox floater and quick keybindings.

## MCP server

Register `rex-voice mcp` in your agent's MCP configuration:

```json
{
  "mcpServers": {
    "rex-voice": {
      "command": "rex-voice",
      "args": ["mcp"]
    }
  }
}
```

### Exposed MCP tools

- `voice_reply({ text?, segments?, agent?, voice?, priority?, condense?, style?, cue?, replaceKey?, ttlMs?, autoplay?, forceSpeak?, turnKey? })` speaks and archives a clip. Passing `turnKey` marks the turn as spoken so the `Stop` hook will not repeat it.
- `voice_cue({ cue, forcePlay? })` plays a short procedural earcon (`info`, `success`, `warn`, `error`, `prompt`, `done`).
- `voice_briefing({ agent?, project?, limit?, markHeard?, voice?, autoplay?, forceSpeak? })` builds and speaks one catchup summary from unheard clips.
- `voice_ask({ question, choices?, timeoutMs?, wait?, agent?, voice?, forceSpeak? })` speaks a question, sends `ntfy` choice buttons when away, and optionally waits for an answer.
- `voice_read({ text?, filePath?, title?, mode?, voice?, segments?, autoplay?, forceSpeak?, priority? })` reads long-form text, markdown, or a file aloud as a replayable clip.
- `voice_control({ action, clipId?, mode?, blockId?, limit?, promptId?, answer?, status? })` runs `status`, `presence`, `prompts`, `respond`, `replay`, `stop`, `skip`, `mute`, `unmute`, `mode`, `catchup`, or `list`.

## Stop hooks

`rex-voice hook <agent>-stop` reads the hook JSON payload on stdin, resolves the project workspace from the payload's `cwd` (or `workspacePaths`) instead of the hook process's working directory, ignores ephemeral `rex-agents` background worker panes and subagent turns by default while allowing persistent (`REX_AGENT_LIFECYCLE=persistent`) and taken-over `rex-agents` sessions to speak (set `REX_VOICE_ALLOW_SUBAGENT=1` or `REX_VOICE_ALLOW_WORKER=1` to override), extracts `<spoken>...</spoken>` blocks when present, condenses markdown and code fences into short spoken prose, and forwards the result to the daemon. It always exits `0` so it never blocks an agent turn.

### Antigravity

Add to `~/.gemini/antigravity/hooks.json` (or your configured Antigravity hooks file):

```json
{
  "Stop": [
    { "type": "command", "command": "rex-voice hook agy-stop", "timeout": 10 }
  ]
}
```

### Claude Code

Add under `hooks.Stop` in `~/.claude/settings.json`:

```json
{
  "hooks": [
    { "type": "command", "command": "rex-voice hook claude-stop", "timeout": 10 }
  ]
}
```

### Codex

Add under `hooks.Stop` in `~/.codex/hooks.json`:

```json
{
  "hooks": [
    { "type": "command", "command": "rex-voice hook codex-stop", "timeout": 10 }
  ]
}
```

### Pi

Copy `integrations/pi-extension/rex-voice.ts` into `~/.pi/agent/extensions/`. The extension listens for `agent_end` and pipes the final assistant response to `rex-voice hook pi-stop` asynchronously. Set `REX_VOICE_BIN` if `rex-voice` is not on Pi's `PATH`.

## Rex floater and quick actions

### Voice Inbox floater (`ctrl+shift+v`)

Copy `integrations/rex-floater/init.lua` to `~/.config/rex/floaters/voice/init.lua`:

```lua
return {
  title = "Voice inbox",
  binding = "ctrl+shift+v",
  execute = { "rex-voice", "ui" },
}
```

### Quick replay and stop actions (`~/.config/rex/init.lua`)

Add replay and stop actions to `~/.config/rex/init.lua`:

```lua
rex.action{
  name = "rex_voice_replay",
  title = "Voice: Replay Last Clip",
  category = "Voice",
  keywords = "voice audio tts replay",
  description = "Replay the most recent rex-voice clip.",
  run = function()
    local result, err = rex.exec({ "rex-voice", "replay" }, { timeout = 10 })
    if not result then error(err or "Failed to replay voice clip.", 0) end
    return result.stdout
  end,
}
rex.bind("ctrl+cmd+v", "rex_voice_replay")

rex.action{
  name = "rex_voice_stop",
  title = "Voice: Stop Playback",
  category = "Voice",
  keywords = "voice audio tts stop mute",
  description = "Stop current rex-voice playback and clear the queue.",
  run = function()
    local result, err = rex.exec({ "rex-voice", "stop" }, { timeout = 10 })
    if not result then error(err or "Failed to stop voice playback.", 0) end
    return result.stdout
  end,
}
rex.bind("ctrl+shift+cmd+v", "rex_voice_stop")
```

Verify your Rex config with:

```bash
rex config check
```
