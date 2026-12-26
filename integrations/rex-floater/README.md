# Rex Floater & Quick Actions Integration

## 1. Voice Inbox Floater (`ctrl+shift+v`)

Copy `init.lua` to `~/.config/rex/floaters/voice/init.lua`:

```lua
return {
  title = "Voice inbox",
  binding = "ctrl+shift+v",
  execute = { "rex-voice", "ui" },
}
```

## 2. Quick Replay & Stop Actions (`~/.config/rex/init.lua`)

Add non-invasive replay and stop actions to your Rex config:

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

```sh
rex config check
```
