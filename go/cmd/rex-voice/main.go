package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/daemon"
	"github.com/enkelm/rex-voice/internal/hooks"
	"github.com/enkelm/rex-voice/internal/mcp"
	"github.com/enkelm/rex-voice/internal/notify"
	"github.com/enkelm/rex-voice/internal/store"
	"github.com/enkelm/rex-voice/internal/stt"
	"github.com/enkelm/rex-voice/internal/tts"
	"github.com/enkelm/rex-voice/internal/types"
)

var version = "0.2.0"

func printHelp() {
	fmt.Printf(`rex-voice v%s - local voice output daemon, MCP server, and SQLite clip archive

Usage:
  rex-voice say <text...> [--agent <name>] [--voice <name>] [--high|--urgent|--ambient] [--condense <auto|always|never>] [--style <memo|alert|brief|verbatim>] [--cue <name>] [--replace <key>] [--ttl <ms>] [--title <title>] [--no-play] [--force] [--json]
  rex-voice cue <info|success|warn|error|prompt|done> [--force] [--json]
  rex-voice briefing [--agent <name>] [--project <name>] [--limit <n>] [--no-mark-heard] [--voice <name>] [--no-play] [--json]
  rex-voice read <file|-> [--title <title>] [--summary] [--voice <name>] [--no-play] [--force] [--json]
  rex-voice ask <question...> [--choices <a,b,c>] [--timeout <sec>] [--no-wait] [--voice <name>] [--json]
  rex-voice presence [--json]
  rex-voice transcribe <audio-file> [--language <code>] [--prompt <text>] [--json]
  rex-voice replay [clipId]
  rex-voice stop | skip | mute | unmute | catchup
  rex-voice mode <off|on|auto> [--pane [blockId]]
  rex-voice ls [--limit <n>] [--status <status>] [--agent <name>] [--json]
  rex-voice status [--json]
  rex-voice mcp
  rex-voice hook <agy-stop|claude-stop|codex-stop|pi-stop>
  rex-voice daemon <run|start|stop|restart|status>
  rex-voice config [show|path|init|set-ntfy <topic> [--server <url>] [--token <tok>]|set-mode <off|on|auto>|set-subagent <suppress|cue|speak> [--cue <name>]|set-summarizer <url> --model <model> [--api-key <key>] [--timeout <ms>]|clear-summarizer|set-stt <url> [--model <model>] [--api-key <key>] [--language <code>]|clear-stt]
  rex-voice setup
`, version)
}

func getFlag(args []string, flag string) (string, bool) {
	for i := 0; i < len(args)-1; i++ {
		if args[i] == flag {
			return args[i+1], true
		}
	}
	return "", false
}

func hasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == flag {
			return true
		}
	}
	return false
}

func positionalArgs(args []string, valueFlags map[string]bool) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		tok := args[i]
		if valueFlags[tok] {
			i++
			continue
		}
		if strings.HasPrefix(tok, "--") {
			continue
		}
		out = append(out, tok)
	}
	return out
}

func printJSON(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

func inferAudioMime(p string) string {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".mp3":
		return "audio/mpeg"
	case ".m4a", ".mp4":
		return "audio/mp4"
	case ".ogg", ".opus":
		return "audio/ogg"
	case ".webm":
		return "audio/webm"
	case ".flac":
		return "audio/flac"
	default:
		return "audio/wav"
	}
}

func runDaemonForeground() int {
	cfgPath := config.DefaultConfigPath()
	cfg := config.Load(cfgPath)

	clipStore, err := store.Open(cfg.DataDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "failed to open SQLite store: %v\n", err)
		return 1
	}
	defer func() { _ = clipStore.Close() }()

	// Share one live config struct across Engine, TTS, STT, and Ntfy so POST /config updates apply immediately.
	suppressMic := cfg.Audio.SuppressDuringMicUse == nil || *cfg.Audio.SuppressDuringMicUse
	eng := daemon.NewEngine(daemon.EngineDeps{
		ConfigPtr:  &cfg,
		ConfigPath: cfgPath,
		Store:      clipStore,
		TTS:        tts.NewManager(&cfg.TTS),
		STT:        stt.NewManager(&cfg.STT),
		Player: audio.NewPlayer(audio.PlayerOptions{
			NativePlayerBin: cfg.Audio.NativePlayerBin,
			DefaultDevice:   cfg.Audio.PreferDevice,
		}),
		RexProbe: audio.NewRexProbe(""),
		PresenceProbe: audio.NewDesktopPresenceProbe(audio.DesktopPresenceProbeOptions{
			NativePlayerBin:      cfg.Audio.NativePlayerBin,
			IdleThresholdSec:     cfg.Audio.DesktopIdleThresholdSec,
			SuppressDuringMicUse: suppressMic,
		}),
		Notifier: notify.NewNtfyNotifier(&cfg.Ntfy),
	})

	doneCh := make(chan struct{})
	srv := daemon.NewServer(eng, daemon.ServerOptions{
		Host: cfg.Host,
		Port: cfg.Port,
		OnShutdown: func() {
			select {
			case <-doneCh:
			default:
				close(doneCh)
			}
		},
	})

	if err := srv.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "failed to start HTTP server: %v\n", err)
		return 1
	}

	fmt.Fprintf(os.Stderr, "rex-voice daemon (go) listening on %s (pid %d)\n", srv.BaseURL(), os.Getpid())

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case <-sigCh:
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Stop(ctx)
		eng.Shutdown(ctx)
	case <-doneCh:
	}
	return 0
}

func run(argv []string) int {
	if len(argv) == 0 || argv[0] == "-h" || argv[0] == "--help" || argv[0] == "help" {
		printHelp()
		return 0
	}
	cmd := argv[0]
	rest := argv[1:]

	if cmd == "-v" || cmd == "--version" {
		fmt.Println(version)
		return 0
	}

	// Stop hooks must ALWAYS exit 0.
	if cmd == "hook" {
		if len(rest) > 0 && hooks.IsValidStopHookKind(rest[0]) {
			hooks.RunStopHook(context.Background(), hooks.StopHookKind(rest[0]))
		}
		return 0
	}

	ctx := context.Background()
	cfgPath := config.DefaultConfigPath()
	cfg := config.Load(cfgPath)
	client := daemon.NewClient(cfg)

	switch cmd {
	case "daemon":
		sub := "status"
		if len(rest) > 0 {
			sub = rest[0]
		}
		switch sub {
		case "run":
			return runDaemonForeground()
		case "start":
			if !client.EnsureDaemon(ctx, 5*time.Second) {
				fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
				return 1
			}
			if h := client.Health(ctx, 2*time.Second); h != nil {
				fmt.Printf("rex-voice daemon running on %s (pid %d, mode %s)\n", client.BaseURL, h.PID, h.Mode)
			} else {
				fmt.Printf("rex-voice daemon started on %s\n", client.BaseURL)
			}
			return 0
		case "stop":
			if err := client.Shutdown(ctx); err != nil {
				fmt.Println("rex-voice daemon is not running")
			} else {
				fmt.Println("rex-voice daemon stopped")
			}
			return 0
		case "restart":
			if !client.RestartDaemon(ctx, 5*time.Second) {
				fmt.Fprintln(os.Stderr, "Failed to restart rex-voice daemon")
				return 1
			}
			if h := client.Health(ctx, 2*time.Second); h != nil {
				fmt.Printf("rex-voice daemon restarted on %s (pid %d, mode %s)\n", client.BaseURL, h.PID, h.Mode)
			} else {
				fmt.Printf("rex-voice daemon restarted on %s\n", client.BaseURL)
			}
			return 0
		case "status":
			h := client.Health(ctx, 2*time.Second)
			if h == nil {
				fmt.Println("rex-voice daemon: stopped")
				return 1
			}
			printJSON(h)
			return 0
		default:
			fmt.Fprintf(os.Stderr, "Unknown daemon subcommand: %s\n", sub)
			return 1
		}

	case "mcp":
		srv := mcp.NewServer(mcp.ServerOptions{Daemon: client})
		if err := srv.Serve(ctx); err != nil {
			fmt.Fprintf(os.Stderr, "mcp error: %v\n", err)
			return 1
		}
		return 0

	case "say":
		vflags := map[string]bool{
			"--agent": true, "--voice": true, "--condense": true, "--style": true,
			"--cue": true, "--replace": true, "--ttl": true, "--title": true,
		}
		text := strings.TrimSpace(strings.Join(positionalArgs(rest, vflags), " "))
		if text == "" {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice say <text...> [flags]")
			return 1
		}
		prio := types.PriorityNormal
		if hasFlag(rest, "--urgent") {
			prio = types.PriorityUrgent
		} else if hasFlag(rest, "--high") {
			prio = types.PriorityHigh
		} else if hasFlag(rest, "--ambient") {
			prio = types.PriorityAmbient
		}
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		agent, _ := getFlag(rest, "--agent")
		if agent == "" {
			agent = "cli"
		}
		voice, _ := getFlag(rest, "--voice")
		cond, _ := getFlag(rest, "--condense")
		style, _ := getFlag(rest, "--style")
		cue, _ := getFlag(rest, "--cue")
		replaceKey, _ := getFlag(rest, "--replace")
		title, _ := getFlag(rest, "--title")
		var ttlMs int
		if ttlStr, ok := getFlag(rest, "--ttl"); ok {
			n, err := strconv.Atoi(ttlStr)
			if err != nil || n <= 0 {
				fmt.Fprintln(os.Stderr, "Invalid --ttl value")
				return 1
			}
			ttlMs = n
		}
		autoplay := !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play")
		cwd, _ := os.Getwd()
		res, err := client.Speak(ctx, types.SpeakRequest{
			Text:       text,
			Agent:      agent,
			Voice:      voice,
			Priority:   prio,
			Condense:   types.CondenseMode(cond),
			Style:      types.SpeakStyle(style),
			Cue:        types.CueName(cue),
			ReplaceKey: replaceKey,
			TTLMs:      ttlMs,
			Title:      title,
			Autoplay:   &autoplay,
			ForceSpeak: hasFlag(rest, "--force"),
			Source:     types.SourceCLI,
			SessionID:  strings.TrimSpace(os.Getenv("REX_SESSION")),
			BlockID:    strings.TrimSpace(os.Getenv("REX_BLOCK")),
			Cwd:        cwd,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "say failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else {
			fmt.Printf("%s (%s) %s\n", res.Clip.ID, res.Clip.Status, res.AudioURL)
		}
		return 0

	case "cue":
		pos := positionalArgs(rest, map[string]bool{})
		if len(pos) == 0 || !types.IsValidCueName(pos[0]) {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice cue <info|success|warn|error|prompt|done> [--force] [--json]")
			return 1
		}
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		cwd, _ := os.Getwd()
		res, err := client.PlayCue(ctx, types.CueRequest{
			Cue:       types.CueName(pos[0]),
			BlockID:   strings.TrimSpace(os.Getenv("REX_BLOCK")),
			Cwd:       cwd,
			ForcePlay: hasFlag(rest, "--force"),
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "cue failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else if res.Played {
			fmt.Printf("cue %s: played (%s)\n", res.Cue, res.Sink)
		} else {
			fmt.Printf("cue %s: skipped (%s)\n", res.Cue, res.Reason)
		}
		return 0

	case "briefing":
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		req := types.BriefingRequest{}
		req.Agent, _ = getFlag(rest, "--agent")
		req.Project, _ = getFlag(rest, "--project")
		req.Voice, _ = getFlag(rest, "--voice")
		if lStr, ok := getFlag(rest, "--limit"); ok {
			if n, err := strconv.Atoi(lStr); err == nil && n > 0 {
				req.Limit = n
			}
		}
		mh := !hasFlag(rest, "--no-mark-heard")
		req.MarkHeard = &mh
		ap := !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play")
		req.Autoplay = &ap
		if hasFlag(rest, "--force") {
			fs := true
			req.ForceSpeak = &fs
		}
		res, err := client.Briefing(ctx, req)
		if err != nil {
			fmt.Fprintf(os.Stderr, "briefing failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else if res.Clip != nil {
			fmt.Printf("%s (%d clip(s), %d marked heard) %s\n", res.Clip.ID, len(res.IncludedClipIDs), res.MarkedHeard, res.AudioURL)
		} else {
			fmt.Printf("No clips for briefing (%s)\n", res.Reason)
		}
		return 0

	case "read":
		vflags := map[string]bool{"--title": true, "--voice": true, "--agent": true}
		pos := positionalArgs(rest, vflags)
		if len(pos) == 0 {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice read <file|-> [--title <title>] [--summary] [--voice <name>] [--no-play] [--force] [--json]")
			return 1
		}
		var text, fp string
		if pos[0] == "-" {
			b, _ := io.ReadAll(os.Stdin)
			text = string(b)
			if strings.TrimSpace(text) == "" {
				fmt.Fprintln(os.Stderr, "No input received on stdin")
				return 1
			}
		} else {
			abs, err := filepath.Abs(pos[0])
			if err != nil {
				fmt.Fprintf(os.Stderr, "Invalid path: %v\n", err)
				return 1
			}
			if _, err := os.Stat(abs); err != nil {
				fmt.Fprintf(os.Stderr, "File not found: %s\n", pos[0])
				return 1
			}
			fp = abs
		}
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		mode := "full"
		if hasFlag(rest, "--summary") {
			mode = "summary"
		}
		ap := !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play")
		title, _ := getFlag(rest, "--title")
		voice, _ := getFlag(rest, "--voice")
		agent, _ := getFlag(rest, "--agent")
		cwd, _ := os.Getwd()
		res, err := client.Read(ctx, types.ReadRequest{
			Text:       text,
			FilePath:   fp,
			Title:      title,
			Mode:       mode,
			Voice:      voice,
			Agent:      agent,
			Autoplay:   &ap,
			ForceSpeak: hasFlag(rest, "--force"),
			SessionID:  strings.TrimSpace(os.Getenv("REX_SESSION")),
			BlockID:    strings.TrimSpace(os.Getenv("REX_BLOCK")),
			Cwd:        cwd,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "read failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else {
			fmt.Printf("%s (%d chunk(s), %s) %s\n", res.Clip.ID, res.ChunkCount, res.Clip.Status, res.AudioURL)
		}
		return 0

	case "ask":
		vflags := map[string]bool{"--choices": true, "--timeout": true, "--voice": true, "--agent": true}
		q := strings.TrimSpace(strings.Join(positionalArgs(rest, vflags), " "))
		if q == "" {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice ask <question...> [--choices <a,b,c>] [--timeout <sec>] [--no-wait] [--voice <name>] [--json]")
			return 1
		}
		var choices []string
		if rawCh, ok := getFlag(rest, "--choices"); ok {
			for _, part := range strings.Split(rawCh, ",") {
				if t := strings.TrimSpace(part); t != "" {
					choices = append(choices, t)
				}
			}
		}
		var timeoutMs int
		if ts, ok := getFlag(rest, "--timeout"); ok {
			sec, err := strconv.ParseFloat(ts, 64)
			if err != nil || sec <= 0 {
				fmt.Fprintln(os.Stderr, "Invalid --timeout value")
				return 1
			}
			timeoutMs = int(sec * 1000)
		}
		wait := !hasFlag(rest, "--no-wait")
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		agent, _ := getFlag(rest, "--agent")
		if agent == "" {
			agent = "cli"
		}
		voice, _ := getFlag(rest, "--voice")
		cwd, _ := os.Getwd()
		res, err := client.Ask(ctx, types.AskRequest{
			Question:   q,
			Choices:    choices,
			TimeoutMs:  timeoutMs,
			Wait:       wait,
			Agent:      agent,
			Voice:      voice,
			ForceSpeak: hasFlag(rest, "--force"),
			SessionID:  strings.TrimSpace(os.Getenv("REX_SESSION")),
			BlockID:    strings.TrimSpace(os.Getenv("REX_BLOCK")),
			Cwd:        cwd,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "ask failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else if res.Prompt.Status == types.PromptAnswered {
			fmt.Println(res.Prompt.Answer)
		} else if !wait {
			fmt.Printf("%s (%s)\n", res.Prompt.ID, res.Prompt.Status)
		} else {
			fmt.Fprintf(os.Stderr, "Prompt %s %s\n", res.Prompt.ID, res.Prompt.Status)
			return 1
		}
		return 0

	case "presence":
		if client.Health(ctx, 1500*time.Millisecond) == nil {
			if hasFlag(rest, "--json") {
				printJSON(map[string]any{"ok": false})
			} else {
				fmt.Println("rex-voice daemon is not running")
			}
			return 1
		}
		p, err := client.Presence(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "presence failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(p)
		} else {
			mic := ""
			if p.DesktopPresence.MicInUse != nil && *p.DesktopPresence.MicInUse {
				mic = " mic=in-use"
			}
			rexState := "idle"
			if p.RexSpeaker.Streaming {
				rexState = "streaming"
			}
			deskState := p.DesktopPresence.Reason
			if p.DesktopPresence.Active {
				deskState = "active"
			}
			fmt.Printf("route=%s mode=%s muted=%v rexSpeaker=%s desktop=%s%s\n",
				p.ActiveRoute, p.Mode, p.Muted, rexState, deskState, mic)
		}
		return 0

	case "transcribe":
		vflags := map[string]bool{"--language": true, "--prompt": true}
		pos := positionalArgs(rest, vflags)
		if len(pos) == 0 {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice transcribe <audio-file> [--language <code>] [--prompt <text>] [--json]")
			return 1
		}
		raw, err := os.ReadFile(pos[0])
		if err != nil {
			fmt.Fprintf(os.Stderr, "Audio file error: %v\n", err)
			return 1
		}
		if !client.EnsureDaemon(ctx, 5*time.Second) {
			fmt.Fprintln(os.Stderr, "Failed to start rex-voice daemon")
			return 1
		}
		lang, _ := getFlag(rest, "--language")
		prompt, _ := getFlag(rest, "--prompt")
		res, err := client.Transcribe(ctx, base64.StdEncoding.EncodeToString(raw), types.TranscribeOptions{
			MimeType: inferAudioMime(pos[0]),
			Filename: filepath.Base(pos[0]),
			Language: lang,
			Prompt:   prompt,
		})
		if err != nil {
			fmt.Fprintf(os.Stderr, "transcribe failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(res)
		} else {
			fmt.Println(res["text"])
		}
		return 0

	case "replay":
		client.EnsureDaemon(ctx, 5*time.Second)
		clipID := ""
		if len(rest) > 0 {
			clipID = rest[0]
		}
		res, err := client.Replay(ctx, clipID)
		if err != nil {
			fmt.Fprintf(os.Stderr, "replay failed: %v\n", err)
			return 1
		}
		if clip, ok := res["clip"].(map[string]any); ok {
			fmt.Printf("Replaying %v: %v\n", clip["id"], clip["text"])
		} else {
			fmt.Println("No clip available")
		}
		return 0

	case "stop":
		res, err := client.Stop(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "stop failed: %v\n", err)
			return 1
		}
		fmt.Printf("Stopped (cleared %v queued)\n", res["cleared"])
		return 0

	case "skip":
		res, err := client.Skip(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "skip failed: %v\n", err)
			return 1
		}
		if skipped, _ := res["skipped"].(bool); skipped {
			fmt.Printf("Skipped %v\n", res["clipId"])
		} else {
			fmt.Println("Nothing playing")
		}
		return 0

	case "mute":
		client.EnsureDaemon(ctx, 5*time.Second)
		_, _ = client.Mute(ctx)
		fmt.Println("Muted")
		return 0

	case "unmute":
		client.EnsureDaemon(ctx, 5*time.Second)
		_, _ = client.Unmute(ctx)
		fmt.Println("Unmuted")
		return 0

	case "catchup":
		client.EnsureDaemon(ctx, 5*time.Second)
		res, err := client.Catchup(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "catchup failed: %v\n", err)
			return 1
		}
		fmt.Printf("Queued %v unheard clip(s)\n", res["queued"])
		return 0

	case "mode":
		if len(rest) == 0 || !types.IsValidMode(rest[0]) {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice mode <off|on|auto> [--pane [blockId]]")
			return 1
		}
		client.EnsureDaemon(ctx, 5*time.Second)
		pane := ""
		if p, ok := getFlag(rest, "--pane"); ok && !strings.HasPrefix(p, "--") {
			pane = p
		} else if hasFlag(rest, "--pane") {
			pane = strings.TrimSpace(os.Getenv("REX_BLOCK"))
		}
		if _, err := client.SetMode(ctx, types.VoiceMode(rest[0]), pane); err != nil {
			fmt.Fprintf(os.Stderr, "mode failed: %v\n", err)
			return 1
		}
		if pane != "" {
			fmt.Printf("Pane %s mode -> %s\n", pane, rest[0])
		} else {
			fmt.Printf("Mode -> %s\n", rest[0])
		}
		return 0

	case "ls":
		limit := 20
		if ls, ok := getFlag(rest, "--limit"); ok {
			if n, err := strconv.Atoi(ls); err == nil && n >= 0 {
				limit = n
			}
		}
		st, _ := getFlag(rest, "--status")
		agent, _ := getFlag(rest, "--agent")
		clips, err := client.ListClips(ctx, limit, types.ClipStatus(st), agent)
		if err != nil {
			fmt.Fprintf(os.Stderr, "ls failed: %v\n", err)
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(clips)
			return 0
		}
		if len(clips) == 0 {
			fmt.Println("No clips found.")
			return 0
		}
		for _, c := range clips {
			prev := strings.Join(strings.Fields(c.Text), " ")
			if len(prev) > 72 {
				prev = prev[:72]
			}
			fmt.Printf("%s  [%-7s]  %-8s  %s\n", c.ID, c.Status, c.Agent, prev)
		}
		return 0

	case "status":
		h := client.Health(ctx, 1500*time.Millisecond)
		if h == nil {
			if hasFlag(rest, "--json") {
				printJSON(map[string]any{"ok": false})
			} else {
				fmt.Println("rex-voice daemon is not running")
			}
			return 1
		}
		if hasFlag(rest, "--json") {
			printJSON(h)
		} else {
			rexState := "idle"
			if h.RexSpeaker.Streaming {
				rexState = "streaming"
			}
			fmt.Printf("rex-voice pid=%d port=%d mode=%s muted=%v queue=%d unheard=%d rexSpeaker=%s tts=%s\n",
				h.PID, h.Port, h.Mode, h.Muted, h.QueueLength, h.UnheardCount, rexState, h.TTS.Backend)
		}
		return 0

	case "ui":
		fmt.Fprintln(os.Stderr, "rex-voice ui runs via the Node TUI launcher. Invoke `rex-voice ui` through bin/rex-voice or `node dist/cli/index.js ui`.")
		return 1

	case "config":
		return runConfigCmd(rest, cfgPath)

	case "setup":
		status := "not created yet; run 'rex-voice config init'"
		if _, err := os.Stat(cfgPath); err == nil {
			status = "exists"
		}
		fmt.Printf(`rex-voice setup guide
=====================
Config file: %s (%s)

1. Antigravity Stop hook (~/.gemini/antigravity/hooks.json):
   Add under "rex-voice":
   {
     "Stop": [
       { "type": "command", "command": "rex-voice hook agy-stop", "timeout": 10 }
     ]
   }

2. Claude Code Stop hook (~/.claude/settings.json):
   Add to hooks.Stop:
   {
     "hooks": [
       { "type": "command", "command": "rex-voice hook claude-stop", "timeout": 10 }
     ]
   }

3. Codex Stop hook (~/.codex/hooks.json):
   Add to hooks.Stop:
   {
     "hooks": [
       { "type": "command", "command": "rex-voice hook codex-stop", "timeout": 10 }
     ]
   }

4. Pi extension:
   Copy integrations/pi-extension/rex-voice.ts into ~/.pi/agent/extensions/

5. MCP server registration:
   {
     "command": "rex-voice",
     "args": ["mcp"]
   }

6. Start daemon and open Voice Inbox TUI:
   rex-voice daemon start
   rex-voice ui
`, cfgPath, status)
		return 0

	default:
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n", cmd)
		printHelp()
		return 1
	}
}

func runConfigCmd(rest []string, cfgPath string) int {
	sub := "show"
	if len(rest) > 0 {
		sub = rest[0]
	}
	switch sub {
	case "path":
		fmt.Println(cfgPath)
		return 0
	case "show":
		printJSON(config.Load(cfgPath))
		return 0
	case "init":
		c := config.Load(cfgPath)
		if err := config.Save(c, cfgPath); err != nil {
			fmt.Fprintf(os.Stderr, "failed to save config: %v\n", err)
			return 1
		}
		fmt.Printf("Saved config to %s\n", cfgPath)
		return 0
	case "set-mode":
		if len(rest) < 2 || !types.IsValidMode(rest[1]) {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice config set-mode <off|on|auto>")
			return 1
		}
		c := config.Load(cfgPath)
		c.Mode = types.VoiceMode(rest[1])
		_ = config.Save(c, cfgPath)
		fmt.Printf("Saved default mode %q in %s\n", rest[1], cfgPath)
		return 0
	case "set-subagent":
		if len(rest) < 2 || !types.IsValidSubagentMode(strings.ToLower(strings.TrimSpace(rest[1]))) {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice config set-subagent <suppress|cue|speak> [--cue <name>]")
			return 1
		}
		c := config.Load(cfgPath)
		c.Audio.SubagentMode = types.SubagentMode(strings.ToLower(strings.TrimSpace(rest[1])))
		if cueVal, ok := getFlag(rest, "--cue"); ok {
			cueNorm := strings.ToLower(strings.TrimSpace(cueVal))
			if !types.IsValidCueName(cueNorm) {
				fmt.Fprintf(os.Stderr, "Invalid cue %q. Expected one of: info, success, warn, error, prompt, done\n", cueVal)
				return 1
			}
			c.Audio.SubagentCue = types.CueName(cueNorm)
		}
		if c.Audio.SubagentCue == "" {
			c.Audio.SubagentCue = types.CueDone
		}
		_ = config.Save(c, cfgPath)
		fmt.Printf("Saved subagent mode %q (cue %q) in %s\n", c.Audio.SubagentMode, c.Audio.SubagentCue, cfgPath)
		return 0
	case "set-ntfy":
		if len(rest) < 2 || strings.HasPrefix(rest[1], "--") {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice config set-ntfy <topic> [--server <url>] [--token <token>]")
			return 1
		}
		c := config.Load(cfgPath)
		c.Ntfy.Enabled = true
		c.Ntfy.Topic = rest[1]
		if s, ok := getFlag(rest, "--server"); ok {
			c.Ntfy.ServerURL = s
		}
		if tok, ok := getFlag(rest, "--token"); ok {
			c.Ntfy.Token = tok
		}
		_ = config.Save(c, cfgPath)
		fmt.Printf("Configured ntfy topic %q in %s\n", c.Ntfy.Topic, cfgPath)
		return 0
	case "set-summarizer":
		model, _ := getFlag(rest, "--model")
		if len(rest) < 2 || strings.HasPrefix(rest[1], "--") || model == "" {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice config set-summarizer <url> --model <model> [--api-key <key>] [--timeout <ms>]")
			return 1
		}
		c := config.Load(cfgPath)
		c.Summarize.URL = rest[1]
		c.Summarize.Model = model
		if k, ok := getFlag(rest, "--api-key"); ok {
			c.Summarize.APIKey = k
		}
		if t, ok := getFlag(rest, "--timeout"); ok {
			if n, err := strconv.Atoi(t); err == nil && n > 0 {
				c.Summarize.TimeoutMs = n
			}
		}
		_ = config.Save(c, cfgPath)
		fmt.Printf("Configured HTTP summarizer (%s @ %s) in %s\n", model, rest[1], cfgPath)
		return 0
	case "clear-summarizer":
		c := config.Load(cfgPath)
		c.Summarize.URL = ""
		c.Summarize.Model = ""
		c.Summarize.APIKey = ""
		c.Summarize.Prompt = ""
		c.Summarize.TimeoutMs = 0
		_ = config.Save(c, cfgPath)
		fmt.Printf("Cleared summarizer in %s\n", cfgPath)
		return 0
	case "set-stt":
		if len(rest) < 2 || strings.HasPrefix(rest[1], "--") {
			fmt.Fprintln(os.Stderr, "Usage: rex-voice config set-stt <url> [--model <model>] [--api-key <key>] [--language <code>]")
			return 1
		}
		c := config.Load(cfgPath)
		c.STT.HTTPURL = rest[1]
		if m, ok := getFlag(rest, "--model"); ok {
			c.STT.HTTPModel = m
		}
		if k, ok := getFlag(rest, "--api-key"); ok {
			c.STT.HTTPAPIKey = k
		}
		if l, ok := getFlag(rest, "--language"); ok {
			c.STT.Language = l
		}
		_ = config.Save(c, cfgPath)
		fmt.Printf("Configured HTTP STT (%s) in %s\n", rest[1], cfgPath)
		return 0
	case "clear-stt":
		c := config.Load(cfgPath)
		c.STT.HTTPURL = ""
		c.STT.HTTPAPIKey = ""
		c.STT.Language = ""
		_ = config.Save(c, cfgPath)
		fmt.Printf("Cleared STT in %s\n", cfgPath)
		return 0
	default:
		fmt.Fprintf(os.Stderr, "Unknown config subcommand: %s\n", sub)
		return 1
	}
}

func main() {
	os.Exit(run(os.Args[1:]))
}
