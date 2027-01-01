package hooks

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/daemon"
	"github.com/enkelm/rex-voice/internal/types"
)

type StopHookKind string

const (
	HookAgyStop    StopHookKind = "agy-stop"
	HookClaudeStop StopHookKind = "claude-stop"
	HookCodexStop  StopHookKind = "codex-stop"
	HookPiStop     StopHookKind = "pi-stop"
)

func IsValidStopHookKind(v string) bool {
	switch StopHookKind(v) {
	case HookAgyStop, HookClaudeStop, HookCodexStop, HookPiStop:
		return true
	default:
		return false
	}
}

type ParsedHookTurn struct {
	Kind      StopHookKind
	Agent     string
	RawText   string
	TurnKey   string
	SessionID string
}

func firstNonEmpty(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok {
			if t := strings.TrimSpace(v); t != "" {
				return t
			}
		}
	}
	return ""
}

func isAssistantRole(v any) bool {
	s, _ := v.(string)
	return s == "assistant" || s == "model"
}

func extractTextFromContent(content any) string {
	if s, ok := content.(string); ok {
		return strings.TrimSpace(s)
	}
	arr, ok := content.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range arr {
		if s, ok := item.(string); ok {
			if t := strings.TrimSpace(s); t != "" {
				parts = append(parts, t)
			}
			continue
		}
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if th, ok := m["thought"].(bool); ok && th {
			continue
		}
		bt, _ := m["type"].(string)
		switch bt {
		case "thinking", "reasoning", "tool_use", "tool_call", "toolCall", "tool_result":
			continue
		}
		if txt, ok := m["text"].(string); ok && (bt == "" || bt == "text" || bt == "output_text") {
			if t := strings.TrimSpace(txt); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func firstVal(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			return v
		}
	}
	return nil
}

func extractAssistantFromEntry(entry any) string {
	m, ok := entry.(map[string]any)
	if !ok {
		return ""
	}
	if m["type"] == "assistant.message" {
		if data, ok := m["data"].(map[string]any); ok {
			if t := extractTextFromContent(firstVal(data, "content", "text")); t != "" {
				return t
			}
		}
	}
	if msg, ok := m["message"].(map[string]any); ok {
		if isAssistantRole(msg["role"]) || m["type"] == "assistant" {
			if t := extractTextFromContent(firstVal(msg, "content", "parts", "text")); t != "" {
				return t
			}
		}
	}
	if pl, ok := m["payload"].(map[string]any); ok {
		if pl["type"] == "agent_message" {
			if s, ok := pl["message"].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		if isAssistantRole(pl["role"]) {
			if t := extractTextFromContent(firstVal(pl, "content", "parts", "text")); t != "" {
				return t
			}
		}
	}
	if item, ok := m["item"].(map[string]any); ok {
		if item["type"] == "agent_message" || isAssistantRole(item["role"]) {
			if t := extractTextFromContent(firstVal(item, "text", "content")); t != "" {
				return t
			}
		}
	}
	if pr, ok := m["plannerResponse"].(map[string]any); ok {
		if t := extractTextFromContent(firstVal(pr, "modifiedResponse", "response")); t != "" {
			return t
		}
	}
	if m["type"] == "PLANNER_RESPONSE" {
		return extractTextFromContent(firstVal(m, "content", "response"))
	}
	typ, _ := m["type"].(string)
	if isAssistantRole(m["role"]) || isAssistantRole(m["author"]) ||
		typ == "assistant" || typ == "model" || typ == "agent_message" || typ == "agent_response" {
		if t := extractTextFromContent(firstVal(m, "content", "parts", "text", "message", "response")); t != "" {
			return t
		}
	}
	return ""
}

func ExtractAssistantFromTranscript(transcriptPath string) string {
	rawBytes, err := os.ReadFile(transcriptPath)
	if err != nil {
		return ""
	}
	raw := string(rawBytes)
	lines := strings.Split(raw, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" {
			continue
		}
		var entry any
		if json.Unmarshal([]byte(line), &entry) == nil {
			if txt := extractAssistantFromEntry(entry); txt != "" {
				return txt
			}
		}
	}

	var whole any
	if json.Unmarshal(rawBytes, &whole) != nil {
		return ""
	}
	switch v := whole.(type) {
	case []any:
		for i := len(v) - 1; i >= 0; i-- {
			if txt := extractAssistantFromEntry(v[i]); txt != "" {
				return txt
			}
		}
	case map[string]any:
		for _, k := range []string{"messages", "entries", "steps"} {
			if list, ok := v[k].([]any); ok {
				for i := len(list) - 1; i >= 0; i-- {
					if txt := extractAssistantFromEntry(list[i]); txt != "" {
						return txt
					}
				}
			}
		}
		return extractAssistantFromEntry(v)
	}
	return ""
}

func buildTurnKey(kind StopHookKind, payload map[string]any, sessionID, rawText string) string {
	explicit := firstNonEmpty(payload, "turnKey", "turn_key", "turnId", "turn_id", "messageId", "message_id")
	if explicit != "" {
		sid := sessionID
		if sid == "" {
			sid = "default"
		}
		return string(kind) + ":" + sid + ":" + explicit
	}
	sum := sha256.Sum256([]byte(string(kind) + "\x00" + sessionID + "\x00" + rawText))
	return string(kind) + ":" + hex.EncodeToString(sum[:])[:16]
}

func ParseStopHookInput(kind StopHookKind, stdinText string) *ParsedHookTurn {
	var payload map[string]any
	_ = json.Unmarshal([]byte(strings.TrimSpace(stdinText)), &payload)
	if payload == nil {
		payload = map[string]any{}
	}

	switch kind {
	case HookAgyStop:
		if fi, ok := payload["fullyIdle"].(bool); ok && !fi {
			return nil
		}
		sid := firstNonEmpty(payload, "conversationId", "conversation_id", "sessionId", "session_id")
		tp := firstNonEmpty(payload, "transcriptPath", "transcript_path")
		raw := firstNonEmpty(payload, "lastAssistantMessage", "last_assistant_message", "assistantText", "response", "message")
		if raw == "" && tp != "" {
			raw = ExtractAssistantFromTranscript(tp)
		}
		if raw == "" {
			return nil
		}
		return &ParsedHookTurn{Kind: kind, Agent: "agy", RawText: raw, SessionID: sid, TurnKey: buildTurnKey(kind, payload, sid, raw)}

	case HookClaudeStop:
		sid := firstNonEmpty(payload, "session_id", "sessionId")
		tp := firstNonEmpty(payload, "transcript_path", "transcriptPath")
		raw := firstNonEmpty(payload, "last_assistant_message", "lastAssistantMessage")
		if raw == "" && tp != "" {
			raw = ExtractAssistantFromTranscript(tp)
		}
		if raw == "" {
			return nil
		}
		return &ParsedHookTurn{Kind: kind, Agent: "claude", RawText: raw, SessionID: sid, TurnKey: buildTurnKey(kind, payload, sid, raw)}

	case HookCodexStop:
		sid := firstNonEmpty(payload, "session_id", "thread_id", "thread-id", "sessionId", "threadId")
		tp := firstNonEmpty(payload, "transcript_path", "rollout_path", "transcriptPath", "rolloutPath")
		raw := firstNonEmpty(payload, "last_assistant_message", "last-assistant-message", "lastAssistantMessage", "message")
		if raw == "" && tp != "" {
			raw = ExtractAssistantFromTranscript(tp)
		}
		if raw == "" {
			return nil
		}
		return &ParsedHookTurn{Kind: kind, Agent: "codex", RawText: raw, SessionID: sid, TurnKey: buildTurnKey(kind, payload, sid, raw)}

	default: // pi-stop
		sid := firstNonEmpty(payload, "session_id", "sessionId")
		tp := firstNonEmpty(payload, "transcript_path", "transcriptPath")
		raw := firstNonEmpty(payload, "last_assistant_message", "lastAssistantMessage", "assistantText", "text", "message")
		if raw == "" && tp != "" {
			raw = ExtractAssistantFromTranscript(tp)
		}
		if raw == "" {
			return nil
		}
		return &ParsedHookTurn{Kind: kind, Agent: "pi", RawText: raw, SessionID: sid, TurnKey: buildTurnKey(kind, payload, sid, raw)}
	}
}

func readStdinWithTimeout(timeout time.Duration) string {
	fi, err := os.Stdin.Stat()
	if err != nil || (fi.Mode()&os.ModeCharDevice) != 0 {
		return ""
	}
	ch := make(chan string, 1)
	go func() {
		b, _ := io.ReadAll(io.LimitReader(os.Stdin, 4<<20))
		ch <- string(b)
	}()
	select {
	case s := <-ch:
		return s
	case <-time.After(timeout):
		return ""
	}
}

func PrepareStopHookSpeakRequest(
	ctx context.Context,
	parsed *ParsedHookTurn,
	cfg types.RexVoiceConfig,
	cwd, sessionID, blockID string,
) (types.SpeakRequest, bool) {
	if parsed == nil {
		return types.SpeakRequest{}, false
	}
	projCfg := config.LoadProjectConfig(cwd)
	sumCfg := config.MergeSummarizeConfig(cfg.Summarize, projCfg)
	spoken := condense.CondenseForSpeech(ctx, parsed.RawText, sumCfg, condense.Options{
		Mode:  projCfg.Condense,
		Style: projCfg.Style,
	})
	if strings.TrimSpace(spoken) == "" {
		return types.SpeakRequest{}, false
	}

	rawText := parsed.RawText
	if projCfg.PersistRawText != nil && !*projCfg.PersistRawText {
		rawText = ""
	}

	return types.SpeakRequest{
		Text:      spoken,
		RawText:   rawText,
		Agent:     parsed.Agent,
		Source:    types.SourceHook,
		Condense:  types.CondenseNever,
		TurnKey:   parsed.TurnKey,
		SessionID: sessionID,
		BlockID:   blockID,
		Cwd:       cwd,
	}, true
}

func RunStopHook(ctx context.Context, kind StopHookKind) {
	if audio.IsWorkerPaneEnv(os.Getenv) {
		return
	}
	stdinText := readStdinWithTimeout(2 * time.Second)
	parsed := ParseStopHookInput(kind, stdinText)
	if parsed == nil {
		return
	}

	cfg := config.Load("")
	cwd, _ := os.Getwd()
	req, ok := PrepareStopHookSpeakRequest(
		ctx,
		parsed,
		cfg,
		cwd,
		strings.TrimSpace(os.Getenv("REX_SESSION")),
		strings.TrimSpace(os.Getenv("REX_BLOCK")),
	)
	if !ok {
		return
	}

	client := daemon.NewClient(cfg)
	if !client.EnsureDaemon(ctx, 3*time.Second) {
		return
	}
	sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, _ = client.Speak(sctx, req)
}
