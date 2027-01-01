package hooks

import (
	"os"
	"path/filepath"
	"testing"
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
