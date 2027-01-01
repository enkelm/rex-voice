package hooks

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/enkelm/rex-voice/internal/config"
)

func TestParseStopHookInputsAndTranscript(t *testing.T) {
	dir := t.TempDir()
	tp := filepath.Join(dir, "transcript.jsonl")
	jsonl := "{\"role\":\"user\",\"content\":\"hi\"}\n{\"role\":\"assistant\",\"content\":[{\"type\":\"thinking\",\"text\":\"secret\"},{\"type\":\"text\",\"text\":\"All tests passed.\"}]}\n"
	if err := os.WriteFile(tp, []byte(jsonl), 0o644); err != nil {
		t.Fatal(err)
	}

	turn := ParseStopHookInput(HookClaudeStop, `{"session_id":"s1","transcript_path":"`+tp+`"}`)
	if turn == nil || turn.Agent != "claude" || turn.RawText != "All tests passed." || turn.SessionID != "s1" {
		t.Fatalf("unexpected parsed turn: %+v", turn)
	}

	// agy-stop skips when fullyIdle=false
	if skip := ParseStopHookInput(HookAgyStop, `{"fullyIdle":false,"lastAssistantMessage":"interim"}`); skip != nil {
		t.Fatalf("expected nil when fullyIdle=false, got %+v", skip)
	}
}

func TestStopHookHonorsProjectConfig(t *testing.T) {
	projDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	projCfg := `{
		"condense": "auto",
		"style": "alert",
		"summarize": { "maxSpokenChars": 90 },
		"persistRawText": false
	}`
	if err := os.WriteFile(filepath.Join(projDir, config.ProjectConfigFileName), []byte(projCfg), 0o644); err != nil {
		t.Fatal(err)
	}

	raw := "First sentence explains the release check finished cleanly. Second sentence adds lots of extra deployment details that should be trimmed by the project maxSpokenChars setting."
	parsed := ParseStopHookInput(HookClaudeStop, `{"session_id":"s-proj","last_assistant_message":"`+raw+`"}`)
	if parsed == nil {
		t.Fatalf("expected parsed turn")
	}

	req, ok := PrepareStopHookSpeakRequest(context.Background(), parsed, config.Default(t.TempDir()), projDir, "rex-s1", "pane-1")
	if !ok {
		t.Fatalf("expected speak request")
	}
	if req.RawText != "" {
		t.Fatalf("expected persistRawText=false to omit rawText, got %q", req.RawText)
	}
	if len([]rune(req.Text)) > 90 {
		t.Fatalf("expected project maxSpokenChars=90 to trim spoken text, got len=%d (%q)", len([]rune(req.Text)), req.Text)
	}
	if req.Condense != "never" {
		t.Fatalf("expected hook request to set condense=never after local condensing, got %q", req.Condense)
	}
}
