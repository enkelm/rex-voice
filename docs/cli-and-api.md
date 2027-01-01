# CLI, TUI, and HTTP API reference

## CLI commands

```bash
# Speak, cues, briefings, read-aloud, and prompts
rex-voice say "Build finished with zero warnings."
rex-voice say --voice marius --cue success "Deploy complete."
rex-voice say --urgent --condense always --style alert "Production health check failed."
rex-voice say --replace build-progress --ttl 15000 "Running integration tests."
rex-voice cue done
rex-voice briefing --limit 10
rex-voice read README.md --title "Project overview" --summary
cat notes.md | rex-voice read - --voice alba
rex-voice ask "Deploy to production?" --choices "Ship,Hold" --timeout 120

# Presence and speech-to-text
rex-voice presence --json
rex-voice transcribe memo.wav --language en

# Playback and mode controls
rex-voice replay                 # replay latest clip from cache
rex-voice replay <clipId>        # replay a specific clip
rex-voice stop                   # stop active playback and clear waiting queue
rex-voice skip                   # skip active clip
rex-voice mute                   # archive clips silently as unheard
rex-voice unmute
rex-voice mode auto              # off | on | auto (add --pane [blockId] for pane override)
rex-voice catchup                # replay all unheard clips in order

# Inspection, UI, and daemon lifecycle
rex-voice ls --limit 10
rex-voice status --json
rex-voice ui                     # interactive Voice Inbox TUI
rex-voice daemon status          # start | stop | restart | status | run
rex-voice setup                  # print hook and MCP configuration snippets
```

## Voice Inbox TUI (`rex-voice ui`)

### Global & Navigation
- `1` / `2` or `Tab` / `Shift+Tab`: switch between **Inbox** and **Settings**.
- `j` / `k` or `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End`: move selection and scroll.
- `?`: open the grouped keyboard shortcuts overlay.
- `Esc`: safely dismiss active modals, live search, or thread view (never quits the app).
- `q` or `Ctrl+C`: close the TUI.

### Inbox
- `h` / `p` / `a` / `u` / `t` / `/`: filter by host, project, agent, unheard status, Timeline vs Threads view, and live search with cursor editing (`x` resets filters).
- `Enter` / `Space`: replay selected clip or open thread.
- `A`: open the Prompt Reply modal for the oldest pending prompt (supports numbered quick choices and custom text replies).
- `b` / `c`: synthesize a spoken briefing or catch up all unheard clips.
- `v`: toggle spoken memo vs original text.
- `r` / `s`: replay latest clip / stop playback and clear queue.
- `m` / `o` / `P`: toggle mute, cycle global mode (`auto` -> `on` -> `off`), or cycle current Rex pane mode.
- `g`: focus the originating Rex pane (`R` refreshes archive, devices, and models).

### Categorized Settings Workspace
- Five focused sections (**Routing**, **Voices & TTS**, **Speech-to-Text**, **Summarizer**, **Alerts (ntfy)**) with a split category rail on wide terminals (`>= 88` cols) and a compact sub-tab bar in narrow floating panes, plus a live bottom inspector explaining each focused setting and inactive dependencies.
- `[` / `]` or `H` / `L`: switch settings section.
- `←` / `→` or `h` / `l`: step toggles, segmented controls, sliders, or cycle picker values inline.
- `Enter` / `Space`: toggle controls, open the searchable **Option Picker Modal** (audio devices, discovered LLM models, agent voices, cue earcons), or open the validated **Text Input Modal** (full cursor movement & paste support).
- `T`: context-aware preview (auditions the focused agent's voice, plays the focused cue earcon, or plays a live voice check; inside voice/cue pickers press `Ctrl+P` to preview highlighted choices).
- `R`: rescan CoreAudio output devices and discovered LLM summarizer models.

## HTTP API

The daemon listens on `http://127.0.0.1:47821` by default.

### Status, presence, and live events

- `GET /health`: daemon PID, port, mode, active route, queue length, unheard count, pending prompts, Rex Speaker state, desktop presence, and TTS/STT worker status.
- `GET /presence`: live snapshot of Rex Speaker, macOS desktop presence (including `micInUse`), active route, mode, and mute state.
- `GET /events`: Server-Sent Events stream (`snapshot`, `clip.created`, `clip.playing`, `clip.finished`, `clip.updated`, `queue.changed`, `route.changed`, `presence.changed`, `prompt.created`, `prompt.resolved`, `cue.played`).

### Speech, cues, briefings, read-aloud, prompts, and STT

- `POST /speak`: synthesize, archive, and queue/route a clip. Supports `priority`, `condense`, `style`, `cue`, `replaceKey`, `ttlMs`, `segments`, `kind`, and `title`.
- `POST /cue`: play a procedural earcon without queueing TTS.
- `POST /briefing`: synthesize one catchup recap clip from unheard clips.
- `POST /read`: chunk and read long-form text, markdown, files, or explicit segments aloud.
- `POST /ask`: create a spoken prompt with optional choices and long-poll `wait`.
- `GET /prompts`, `GET /prompts/:id`, `POST /prompts/:id/respond`: list, inspect, and answer prompts.
- `POST /transcribe`: transcribe raw audio bytes or JSON `{ audioBase64, mimeType?, filename?, language?, prompt? }`.

### Archive, RSS feed, playback, and settings

- `GET /clips`, `GET /clips/:id`, `GET /clips/:id/audio`: list and stream archived clips (`?limit=&status=&kind=&agent=&sessionId=&host=&project=&q=`), with HTTP `Range` (`206 Partial Content`) support.
- `GET /feed.xml`: private RSS 2.0 podcast enclosure feed of clips (`?kind=&agent=&limit=`).
- `POST /playback/{replay,stop,skip,mute,unmute,mode,catchup}`: playback and mode controls.
- `GET /config`, `POST /config`, `GET /devices`, `GET /models`: live configuration updates, CoreAudio device listing, and OpenAI model discovery.
- `GET /`: mobile replay page using `navigator.audioSession.type = "transient"`.
