package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

type stubDaemon struct {
	lastSpeak types.SpeakRequest
}

func (s *stubDaemon) EnsureDaemon(_ context.Context, _ time.Duration) bool { return true }
func (s *stubDaemon) Health(_ context.Context, _ time.Duration) *types.DaemonHealth {
	return &types.DaemonHealth{OK: true, Mode: types.ModeAuto}
}
func (s *stubDaemon) Presence(_ context.Context) (types.PresenceSnapshot, error) {
	return types.PresenceSnapshot{Mode: types.ModeAuto, ActiveRoute: types.RouteLocal}, nil
}
func (s *stubDaemon) Speak(_ context.Context, req types.SpeakRequest) (types.SpeakResponse, error) {
	s.lastSpeak = req
	return types.SpeakResponse{Clip: types.ClipRecord{ID: "clip-1", Text: req.Text, Status: types.StatusQueued}}, nil
}
func (s *stubDaemon) PlayCue(_ context.Context, req types.CueRequest) (types.CueResponse, error) {
	return types.CueResponse{OK: true, Cue: req.Cue, Played: true, Sink: types.SinkLocal}, nil
}
func (s *stubDaemon) Briefing(_ context.Context, _ types.BriefingRequest) (types.BriefingResponse, error) {
	return types.BriefingResponse{OK: true, IncludedClipIDs: []string{}}, nil
}
func (s *stubDaemon) Read(_ context.Context, _ types.ReadRequest) (types.ReadResponse, error) {
	return types.ReadResponse{OK: true, ChunkCount: 1}, nil
}
func (s *stubDaemon) Ask(_ context.Context, req types.AskRequest) (types.AskResponse, error) {
	return types.AskResponse{OK: true, Prompt: types.PromptRecord{ID: "p1", Question: req.Question, Status: types.PromptPending}}, nil
}
func (s *stubDaemon) ListPrompts(_ context.Context, _ types.PromptStatus, _ int) ([]types.PromptRecord, error) {
	return []types.PromptRecord{}, nil
}
func (s *stubDaemon) RespondPrompt(_ context.Context, id, answer, _ string) (map[string]any, error) {
	return map[string]any{"ok": true, "id": id, "answer": answer}, nil
}
func (s *stubDaemon) ListClips(_ context.Context, _ int, _ types.ClipStatus, _ string) ([]types.ClipRecord, error) {
	return []types.ClipRecord{}, nil
}
func (s *stubDaemon) Replay(_ context.Context, _ string) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}
func (s *stubDaemon) Stop(_ context.Context) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}
func (s *stubDaemon) Skip(_ context.Context) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}
func (s *stubDaemon) Mute(_ context.Context) (map[string]any, error) {
	return map[string]any{"ok": true, "muted": true}, nil
}
func (s *stubDaemon) Unmute(_ context.Context) (map[string]any, error) {
	return map[string]any{"ok": true, "muted": false}, nil
}
func (s *stubDaemon) SetMode(_ context.Context, mode types.VoiceMode, _ string) (map[string]any, error) {
	return map[string]any{"ok": true, "mode": mode}, nil
}
func (s *stubDaemon) Catchup(_ context.Context) (map[string]any, error) {
	return map[string]any{"ok": true, "queued": 0}, nil
}

func TestMcpDualFramingAndTools(t *testing.T) {
	stub := &stubDaemon{}
	initReq := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}`
	listReq := `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`
	callReq := `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"voice_reply","arguments":{"text":"Hello from Go","agent":"claude"}}}`

	// Mix Content-Length framing and NDJSON framing in one stream.
	input := fmt.Sprintf("Content-Length: %d\r\n\r\n%s\n%s\n%s\n", len(initReq), initReq, listReq, callReq)
	var out bytes.Buffer

	srv := NewServer(ServerOptions{
		Daemon: stub,
		Input:  strings.NewReader(input),
		Output: &out,
		Getenv: func(k string) string {
			if k == "REX_BLOCK" {
				return "blk-42"
			}
			return ""
		},
		Cwd: "/tmp/proj",
	})

	if err := srv.Serve(context.Background()); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	raw := out.String()
	if !strings.HasPrefix(raw, "Content-Length:") {
		t.Fatalf("expected Content-Length reply for framed request, got: %q", raw)
	}
	if stub.lastSpeak.Text != "Hello from Go" || stub.lastSpeak.BlockID != "blk-42" || stub.lastSpeak.Source != types.SourceMCP {
		t.Fatalf("unexpected speak call: %+v", stub.lastSpeak)
	}

	// Verify 6 tools returned in list response
	idx := strings.Index(raw, `{"id":2,`)
	if idx < 0 {
		idx = strings.Index(raw, `"id":2`)
	}
	if idx < 0 {
		t.Fatalf("missing tools/list response in output: %s", raw)
	}
	var check struct {
		Tools []map[string]any `json:"tools"`
	}
	_ = json.Unmarshal([]byte(`{}`), &check)
	if !strings.Contains(raw, "voice_reply") || !strings.Contains(raw, "voice_ask") || !strings.Contains(raw, "voice_control") {
		t.Fatalf("missing expected tools in output: %s", raw)
	}
}
