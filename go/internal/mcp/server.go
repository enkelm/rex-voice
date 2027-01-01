package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

type DaemonClient interface {
	EnsureDaemon(ctx context.Context, timeout time.Duration) bool
	Health(ctx context.Context, timeout time.Duration) *types.DaemonHealth
	Presence(ctx context.Context) (types.PresenceSnapshot, error)
	Speak(ctx context.Context, req types.SpeakRequest) (types.SpeakResponse, error)
	PlayCue(ctx context.Context, req types.CueRequest) (types.CueResponse, error)
	Briefing(ctx context.Context, req types.BriefingRequest) (types.BriefingResponse, error)
	Read(ctx context.Context, req types.ReadRequest) (types.ReadResponse, error)
	Ask(ctx context.Context, req types.AskRequest) (types.AskResponse, error)
	ListPrompts(ctx context.Context, status types.PromptStatus, limit int) ([]types.PromptRecord, error)
	RespondPrompt(ctx context.Context, id, answer, answeredBy string) (map[string]any, error)
	ListClips(ctx context.Context, limit int, status types.ClipStatus, agent string) ([]types.ClipRecord, error)
	Replay(ctx context.Context, clipID string) (map[string]any, error)
	Stop(ctx context.Context) (map[string]any, error)
	Skip(ctx context.Context) (map[string]any, error)
	Mute(ctx context.Context) (map[string]any, error)
	Unmute(ctx context.Context) (map[string]any, error)
	SetMode(ctx context.Context, mode types.VoiceMode, blockID string) (map[string]any, error)
	Catchup(ctx context.Context) (map[string]any, error)
}

type framingMode string

const (
	framingNewline       framingMode = "newline"
	framingContentLength framingMode = "content-length"
)

const defaultProtocolVersion = "2024-11-05"

var serverInfo = map[string]string{
	"name":    "rex-voice",
	"version": "0.2.1",
}

func cueNameStrings() []string {
	out := make([]string, len(types.AllCueNames))
	for i, c := range types.AllCueNames {
		out[i] = string(c)
	}
	return out
}

func toolsSchema() []map[string]any {
	cues := cueNameStrings()
	segSchema := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"text":    map[string]any{"type": "string", "description": "Spoken text for this segment."},
			"voice":   map[string]any{"type": "string", "description": "Optional voice override for this segment."},
			"pauseMs": map[string]any{"type": "number", "description": "Optional silence in milliseconds after this segment."},
			"cue":     map[string]any{"type": "string", "enum": cues, "description": "Optional earcon played before this segment."},
		},
		"required": []string{"text"},
	}

	return []map[string]any{
		{
			"name":        "voice_reply",
			"description": "Speak a short, natural voice summary to the user through rex-voice and archive it as a replayable clip.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"text":       map[string]any{"type": "string", "description": "Natural, concise spoken text to read aloud (optional when segments is provided)."},
					"agent":      map[string]any{"type": "string", "description": "Agent identifier (e.g. claude, codex, pi, agy)."},
					"voice":      map[string]any{"type": "string", "description": "Optional voice name override."},
					"priority":   map[string]any{"type": "string", "enum": []string{"ambient", "normal", "high", "urgent"}, "description": "Queue priority; 'high' jumps to front, 'urgent' preempts active playback."},
					"condense":   map[string]any{"type": "string", "enum": []string{"auto", "always", "never"}, "description": "Daemon-side speech condensing mode."},
					"style":      map[string]any{"type": "string", "enum": []string{"memo", "alert", "brief", "verbatim"}, "description": "Spoken rewriting style when condensing is active."},
					"cue":        map[string]any{"type": "string", "enum": cues, "description": "Optional earcon prepended before speech."},
					"replaceKey": map[string]any{"type": "string", "description": "Coalesce key; replaces any queued clip sharing the same key."},
					"ttlMs":      map[string]any{"type": "number", "description": "Drop from live playback if queued longer than ttlMs milliseconds."},
					"segments":   map[string]any{"type": "array", "items": segSchema, "description": "Multi-segment or multi-voice sequence concatenated into one clip."},
					"autoplay":   map[string]any{"type": "boolean", "description": "Whether to play automatically after synthesis (default true)."},
					"forceSpeak": map[string]any{"type": "boolean", "description": "Play locally even if Rex Speaker is not streaming."},
					"turnKey":    map[string]any{"type": "string", "description": "Optional turn deduplication key to prevent Stop hook double-speaking."},
				},
			},
		},
		{
			"name":        "voice_cue",
			"description": "Play a short non-speech audio earcon (info, success, warn, error, prompt, done).",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"cue":       map[string]any{"type": "string", "enum": cues, "description": "Earcon name to play."},
					"forcePlay": map[string]any{"type": "boolean", "description": "Play locally even when muted or away."},
				},
				"required": []string{"cue"},
			},
		},
		{
			"name":        "voice_briefing",
			"description": "Synthesize one spoken catchup recap of unheard clips.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"agent":      map[string]any{"type": "string", "description": "Filter unheard clips by agent name."},
					"project":    map[string]any{"type": "string", "description": "Filter unheard clips by project basename."},
					"limit":      map[string]any{"type": "number", "description": "Maximum number of unheard clips to include."},
					"markHeard":  map[string]any{"type": "boolean", "description": "Mark included unheard clips as played (default true)."},
					"voice":      map[string]any{"type": "string", "description": "Optional voice name override."},
					"autoplay":   map[string]any{"type": "boolean", "description": "Whether to play automatically after synthesis (default true)."},
					"forceSpeak": map[string]any{"type": "boolean", "description": "Play locally even if Rex Speaker is not streaming."},
				},
			},
		},
		{
			"name":        "voice_ask",
			"description": "Ask the user a spoken question (and send actionable ntfy choice buttons when away). Set wait=true to wait for the answer.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"question":   map[string]any{"type": "string", "description": "Concise spoken question for the user."},
					"choices":    map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "Optional short answer choices (up to 3 become ntfy action buttons)."},
					"timeoutMs":  map[string]any{"type": "number", "description": "Prompt expiry / wait timeout in milliseconds."},
					"wait":       map[string]any{"type": "boolean", "description": "Wait until the user answers or the prompt times out."},
					"agent":      map[string]any{"type": "string", "description": "Agent identifier."},
					"voice":      map[string]any{"type": "string", "description": "Optional voice name override."},
					"forceSpeak": map[string]any{"type": "boolean", "description": "Play locally even if Rex Speaker is not streaming."},
				},
				"required": []string{"question"},
			},
		},
		{
			"name":        "voice_read",
			"description": "Read long-form text, markdown, or a file aloud as a replayable clip.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"text":       map[string]any{"type": "string", "description": "Inline text or markdown content to read aloud."},
					"filePath":   map[string]any{"type": "string", "description": "Path to a local file to read aloud."},
					"title":      map[string]any{"type": "string", "description": "Optional title announced and saved with the clip."},
					"mode":       map[string]any{"type": "string", "enum": []string{"full", "summary"}, "description": "Read full cleaned text or a spoken summary (default 'full')."},
					"voice":      map[string]any{"type": "string", "description": "Optional voice name override."},
					"segments":   map[string]any{"type": "array", "items": segSchema, "description": "Explicit pre-split segments to synthesize."},
					"autoplay":   map[string]any{"type": "boolean", "description": "Whether to play automatically after synthesis (default true)."},
					"forceSpeak": map[string]any{"type": "boolean", "description": "Play locally even if Rex Speaker is not streaming."},
					"priority":   map[string]any{"type": "string", "enum": []string{"ambient", "normal", "high", "urgent"}, "description": "Queue priority (default 'ambient')."},
				},
			},
		},
		{
			"name":        "voice_control",
			"description": "Inspect rex-voice status, presence, clips, or prompts, or control playback (replay, stop, skip, mute, unmute, mode, catchup, respond).",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action": map[string]any{
						"type":        "string",
						"enum":        []string{"status", "presence", "prompts", "respond", "replay", "stop", "skip", "mute", "unmute", "mode", "catchup", "list"},
						"description": "Control action to execute.",
					},
					"mode":     map[string]any{"type": "string", "enum": []string{"off", "on", "auto"}, "description": "Target voice mode when action is 'mode'."},
					"clipId":   map[string]any{"type": "string", "description": "Optional clip ID when action is 'replay'."},
					"blockId":  map[string]any{"type": "string", "description": "Optional Rex pane/block ID for pane-scoped mode override."},
					"limit":    map[string]any{"type": "number", "description": "Max items to return when action is 'list' or 'prompts'."},
					"promptId": map[string]any{"type": "string", "description": "Prompt ID when action is 'respond'."},
					"answer":   map[string]any{"type": "string", "description": "Answer text when action is 'respond'."},
					"status":   map[string]any{"type": "string", "enum": []string{"pending", "answered", "timed_out", "cancelled"}, "description": "Optional prompt status filter when action is 'prompts'."},
				},
				"required": []string{"action"},
			},
		},
	}
}

type ServerOptions struct {
	Daemon DaemonClient
	Input  io.Reader
	Output io.Writer
	Getenv func(string) string
	Cwd    string
}

type Server struct {
	daemon DaemonClient
	input  io.Reader
	output io.Writer
	getenv func(string) string
	cwd    string
}

func NewServer(opts ServerOptions) *Server {
	in := opts.Input
	if in == nil {
		in = os.Stdin
	}
	out := opts.Output
	if out == nil {
		out = os.Stdout
	}
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	cwd := opts.Cwd
	if cwd == "" {
		cwd, _ = os.Getwd()
	}
	return &Server{
		daemon: opts.Daemon,
		input:  in,
		output: out,
		getenv: getenv,
		cwd:    cwd,
	}
}

func (s *Server) Serve(ctx context.Context) error {
	br := bufio.NewReaderSize(s.input, 64*1024)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		// Skip leading CR/LF between messages.
		for {
			b, err := br.ReadByte()
			if err != nil {
				if err == io.EOF {
					return nil
				}
				return err
			}
			if b != '\r' && b != '\n' {
				_ = br.UnreadByte()
				break
			}
		}

		peek, err := br.Peek(16)
		if err != nil && err != io.EOF && err != bufio.ErrBufferFull && len(peek) == 0 {
			return err
		}

		lowerPeek := strings.ToLower(string(peek))
		if strings.HasPrefix(lowerPeek, "content-length:") || strings.HasPrefix(lowerPeek, "content-length ") {
			contentLen := -1
			for {
				line, err := br.ReadString('\n')
				if err != nil && len(line) == 0 {
					return nil
				}
				trimmed := strings.TrimRight(line, "\r\n")
				if trimmed == "" {
					break
				}
				if idx := strings.IndexByte(trimmed, ':'); idx > 0 {
					key := strings.ToLower(strings.TrimSpace(trimmed[:idx]))
					val := strings.TrimSpace(trimmed[idx+1:])
					if key == "content-length" {
						if n, convErr := strconv.Atoi(val); convErr == nil && n >= 0 {
							contentLen = n
						}
					}
				}
			}
			if contentLen < 0 {
				s.sendError(nil, -32700, "Invalid Content-Length header", framingContentLength)
				continue
			}
			body := make([]byte, contentLen)
			if _, err := io.ReadFull(br, body); err != nil {
				return nil
			}
			s.handleRawMessage(ctx, body, framingContentLength)
			continue
		}

		line, err := br.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			s.handleRawMessage(ctx, bytes.TrimSpace(line), framingNewline)
		}
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func (s *Server) writePayload(payload map[string]any, framing framingMode) {
	b, err := json.Marshal(payload)
	if err != nil {
		return
	}
	if framing == framingContentLength {
		_, _ = fmt.Fprintf(s.output, "Content-Length: %d\r\n\r\n%s", len(b), b)
	} else {
		_, _ = s.output.Write(append(b, '\n'))
	}
}

func (s *Server) sendResult(id any, result any, framing framingMode) {
	s.writePayload(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	}, framing)
}

func (s *Server) sendError(id any, code int, message string, framing framingMode) {
	s.writePayload(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": message},
	}, framing)
}

func (s *Server) handleRawMessage(ctx context.Context, raw []byte, framing framingMode) {
	var msg map[string]any
	if err := json.Unmarshal(raw, &msg); err != nil {
		s.sendError(nil, -32700, "Parse error", framing)
		return
	}
	if msg == nil {
		s.sendError(nil, -32600, "Invalid Request", framing)
		return
	}

	id, hasID := msg["id"]
	method, _ := msg["method"].(string)
	if method == "" {
		if hasID {
			s.sendError(id, -32600, "Missing method", framing)
		}
		return
	}
	if method == "notifications/initialized" || strings.HasPrefix(method, "notifications/") || !hasID {
		return
	}

	params, _ := msg["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}

	switch method {
	case "initialize":
		ver, _ := params["protocolVersion"].(string)
		if ver == "" {
			ver = defaultProtocolVersion
		}
		s.sendResult(id, map[string]any{
			"protocolVersion": ver,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      serverInfo,
		}, framing)
	case "ping":
		s.sendResult(id, map[string]any{}, framing)
	case "tools/list":
		s.sendResult(id, map[string]any{"tools": toolsSchema()}, framing)
	case "tools/call":
		res := s.handleToolCall(ctx, params)
		s.sendResult(id, res, framing)
	default:
		s.sendError(id, -32601, "Method not found: "+method, framing)
	}
}

func toolText(v any) map[string]any {
	b, _ := json.MarshalIndent(v, "", "  ")
	return map[string]any{
		"content": []map[string]string{{"type": "text", "text": string(b)}},
	}
}

func toolErr(msg string) map[string]any {
	return map[string]any{
		"content": []map[string]string{{"type": "text", "text": msg}},
		"isError": true,
	}
}

func strArg(args map[string]any, k string) string {
	v, _ := args[k].(string)
	return v
}

func boolArg(args map[string]any, k string) (bool, bool) {
	v, ok := args[k].(bool)
	return v, ok
}

func intArg(args map[string]any, k string) (int, bool) {
	v, ok := args[k].(float64)
	if !ok {
		return 0, false
	}
	return int(v), true
}

func parseSegmentsArg(raw any) []types.SpeechSegment {
	arr, ok := raw.([]any)
	if !ok {
		return nil
	}
	var out []types.SpeechSegment
	for _, entry := range arr {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		txt := strArg(m, "text")
		if strings.TrimSpace(txt) == "" {
			continue
		}
		seg := types.SpeechSegment{
			Text:  txt,
			Voice: strings.TrimSpace(strArg(m, "voice")),
		}
		if p, ok := intArg(m, "pauseMs"); ok {
			seg.PauseMs = &p
		}
		if c := strArg(m, "cue"); types.IsValidCueName(c) {
			seg.Cue = types.CueName(c)
		}
		out = append(out, seg)
	}
	return out
}

func (s *Server) handleToolCall(ctx context.Context, params map[string]any) map[string]any {
	toolName, _ := params["name"].(string)
	args, _ := params["arguments"].(map[string]any)
	if args == nil {
		args = map[string]any{}
	}

	if !s.daemon.EnsureDaemon(ctx, 5*time.Second) {
		return toolErr("rex-voice daemon is unavailable and could not be started")
	}

	rexSession := strings.TrimSpace(s.getenv("REX_SESSION"))
	rexBlock := strings.TrimSpace(s.getenv("REX_BLOCK"))

	switch toolName {
	case "voice_reply":
		segs := parseSegmentsArg(args["segments"])
		text := strArg(args, "text")
		if strings.TrimSpace(text) == "" && len(segs) == 0 {
			return toolErr("Missing required argument: text (or segments)")
		}
		if rawCue, exists := args["cue"]; exists && rawCue != nil {
			cs, _ := rawCue.(string)
			if !types.IsValidCueName(cs) {
				return toolErr("Invalid cue")
			}
		}
		agent := strArg(args, "agent")
		if agent == "" {
			agent = "agent"
		}
		prio := types.PriorityNormal
		if p := strArg(args, "priority"); types.IsValidPriority(p) {
			prio = types.SpeakPriority(p)
		}
		autoplay := true
		if ap, ok := boolArg(args, "autoplay"); ok {
			autoplay = ap
		}
		forceSpeak, _ := boolArg(args, "forceSpeak")
		ttlMs, _ := intArg(args, "ttlMs")
		if ttlMs < 0 {
			ttlMs = 0
		}
		req := types.SpeakRequest{
			Text:       text,
			Agent:      agent,
			Voice:      strArg(args, "voice"),
			Priority:   prio,
			ReplaceKey: strings.TrimSpace(strArg(args, "replaceKey")),
			TTLMs:      ttlMs,
			Segments:   segs,
			Autoplay:   &autoplay,
			ForceSpeak: forceSpeak,
			TurnKey:    strArg(args, "turnKey"),
			Source:     types.SourceMCP,
			SessionID:  rexSession,
			BlockID:    rexBlock,
			Cwd:        s.cwd,
		}
		if c := strArg(args, "condense"); types.IsValidCondenseMode(c) {
			req.Condense = types.CondenseMode(c)
		}
		if st := strArg(args, "style"); types.IsValidSpeakStyle(st) {
			req.Style = types.SpeakStyle(st)
		}
		if cue := strArg(args, "cue"); types.IsValidCueName(cue) {
			req.Cue = types.CueName(cue)
		}
		res, err := s.daemon.Speak(ctx, req)
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(res)

	case "voice_cue":
		cue := strArg(args, "cue")
		if !types.IsValidCueName(cue) {
			return toolErr("Invalid or missing cue")
		}
		fp, _ := boolArg(args, "forcePlay")
		res, err := s.daemon.PlayCue(ctx, types.CueRequest{
			Cue:       types.CueName(cue),
			BlockID:   rexBlock,
			Cwd:       s.cwd,
			ForcePlay: fp,
		})
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(res)

	case "voice_briefing":
		req := types.BriefingRequest{
			Agent:   strArg(args, "agent"),
			Project: strArg(args, "project"),
			Voice:   strArg(args, "voice"),
		}
		if lim, ok := intArg(args, "limit"); ok && lim > 0 {
			req.Limit = lim
		}
		if mh, ok := boolArg(args, "markHeard"); ok {
			req.MarkHeard = &mh
		}
		if ap, ok := boolArg(args, "autoplay"); ok {
			req.Autoplay = &ap
		}
		if fs, ok := boolArg(args, "forceSpeak"); ok {
			req.ForceSpeak = &fs
		}
		res, err := s.daemon.Briefing(ctx, req)
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(res)

	case "voice_ask":
		q := strArg(args, "question")
		if strings.TrimSpace(q) == "" {
			return toolErr("Missing required argument: question")
		}
		var choices []string
		if rawCh, ok := args["choices"].([]any); ok {
			for _, c := range rawCh {
				if cs, ok := c.(string); ok && strings.TrimSpace(cs) != "" {
					choices = append(choices, strings.TrimSpace(cs))
				}
			}
		}
		agent := strArg(args, "agent")
		if agent == "" {
			agent = "agent"
		}
		wait, _ := boolArg(args, "wait")
		fs, _ := boolArg(args, "forceSpeak")
		timeoutMs, _ := intArg(args, "timeoutMs")
		if timeoutMs < 0 {
			timeoutMs = 0
		}
		res, err := s.daemon.Ask(ctx, types.AskRequest{
			Question:   q,
			Choices:    choices,
			TimeoutMs:  timeoutMs,
			Wait:       wait,
			Agent:      agent,
			Voice:      strArg(args, "voice"),
			ForceSpeak: fs,
			SessionID:  rexSession,
			BlockID:    rexBlock,
			Cwd:        s.cwd,
		})
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(res)

	case "voice_read":
		segs := parseSegmentsArg(args["segments"])
		text := strArg(args, "text")
		fp := strArg(args, "filePath")
		if strings.TrimSpace(text) == "" && strings.TrimSpace(fp) == "" && len(segs) == 0 {
			return toolErr("Missing required argument: text, filePath, or segments")
		}
		req := types.ReadRequest{
			Text:      text,
			FilePath:  fp,
			Title:     strArg(args, "title"),
			Voice:     strArg(args, "voice"),
			Segments:  segs,
			SessionID: rexSession,
			BlockID:   rexBlock,
			Cwd:       s.cwd,
		}
		if m := strArg(args, "mode"); m == "summary" || m == "full" {
			req.Mode = m
		}
		if ap, ok := boolArg(args, "autoplay"); ok {
			req.Autoplay = &ap
		}
		if fs, ok := boolArg(args, "forceSpeak"); ok {
			req.ForceSpeak = fs
		}
		if p := strArg(args, "priority"); types.IsValidPriority(p) {
			req.Priority = types.SpeakPriority(p)
		}
		res, err := s.daemon.Read(ctx, req)
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(res)

	case "voice_control":
		action := strArg(args, "action")
		if action == "" {
			return toolErr("Missing required argument: action")
		}
		var payload any
		var err error
		switch action {
		case "status":
			payload = s.daemon.Health(ctx, 2*time.Second)
		case "presence":
			payload, err = s.daemon.Presence(ctx)
		case "prompts":
			lim, _ := intArg(args, "limit")
			var st types.PromptStatus
			if sp := strArg(args, "status"); types.IsValidPromptStatus(sp) {
				st = types.PromptStatus(sp)
			}
			prompts, e := s.daemon.ListPrompts(ctx, st, lim)
			payload, err = map[string]any{"prompts": prompts}, e
		case "respond":
			pid := strings.TrimSpace(strArg(args, "promptId"))
			ans := strings.TrimSpace(strArg(args, "answer"))
			if pid == "" || ans == "" {
				return toolErr("Missing required arguments: promptId and answer")
			}
			payload, err = s.daemon.RespondPrompt(ctx, pid, ans, "mcp")
		case "replay":
			payload, err = s.daemon.Replay(ctx, strArg(args, "clipId"))
		case "stop":
			payload, err = s.daemon.Stop(ctx)
		case "skip":
			payload, err = s.daemon.Skip(ctx)
		case "mute":
			payload, err = s.daemon.Mute(ctx)
		case "unmute":
			payload, err = s.daemon.Unmute(ctx)
		case "catchup":
			payload, err = s.daemon.Catchup(ctx)
		case "list":
			lim := 20
			if l, ok := intArg(args, "limit"); ok && l > 0 {
				lim = l
			}
			clips, e := s.daemon.ListClips(ctx, lim, "", "")
			payload, err = map[string]any{"clips": clips}, e
		case "mode":
			m := strArg(args, "mode")
			if !types.IsValidMode(m) {
				return toolErr("Invalid or missing mode (expected off|on|auto)")
			}
			bid := strArg(args, "blockId")
			if bid == "" {
				bid = rexBlock
			}
			payload, err = s.daemon.SetMode(ctx, types.VoiceMode(m), bid)
		default:
			return toolErr("Unknown action: " + action)
		}
		if err != nil {
			return toolErr(err.Error())
		}
		return toolText(payload)

	default:
		return toolErr("Unknown tool: " + toolName)
	}
}
