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

func TestStopHookPrefersPayloadCwdAndWorkspacePaths(t *testing.T) {
	hookConfigDir := t.TempDir()
	projDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, config.ProjectConfigFileName), []byte(`{"persistRawText":false}`), 0o644); err != nil {
		t.Fatal(err)
	}

	parsed := ParseStopHookInput(
		HookAgyStop,
		`{"fullyIdle":true,"conversationId":"conv-cwd","cwd":"`+projDir+`","lastAssistantMessage":"Deployed cleanly."}`,
	)
	if parsed == nil || parsed.Cwd != projDir {
		t.Fatalf("expected parsed Cwd=%q, got %+v", projDir, parsed)
	}

	// PrepareStopHookSpeakRequest uses parsed.Cwd over the hook process cwd (e.g. ~/.gemini/config)
	req, ok := PrepareStopHookSpeakRequest(context.Background(), parsed, config.Default(t.TempDir()), hookConfigDir, "", "")
	if !ok {
		t.Fatalf("expected speak request")
	}
	if req.Cwd != projDir {
		t.Fatalf("expected req.Cwd=%q, got %q", projDir, req.Cwd)
	}
	if req.RawText != "" {
		t.Fatalf("expected project config in payload cwd to disable rawText, got %q", req.RawText)
	}

	// Falls back to workspacePaths[0] when cwd is absent
	fromWorkspace := ParseStopHookInput(
		HookAgyStop,
		`{"fullyIdle":true,"workspacePaths":["/Users/dev/my-app","/Users/dev/other"],"lastAssistantMessage":"Done."}`,
	)
	if fromWorkspace == nil || fromWorkspace.Cwd != "/Users/dev/my-app" {
		t.Fatalf("expected workspacePaths fallback cwd, got %+v", fromWorkspace)
	}
}

func TestStopHookDetectsSubagents(t *testing.T) {
	dir := t.TempDir()

	// 1. Antigravity subagent transcript: SYSTEM_MESSAGE with [Message] + sender= and no USER_INPUT
	subagentPath := filepath.Join(dir, "subagent.jsonl")
	subagentJSONL := "{\"step_index\":0,\"source\":\"SYSTEM\",\"type\":\"SYSTEM_MESSAGE\",\"content\":\"The following is a <SYSTEM_MESSAGE>\\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-1 priority=HIGH content=Check repo\"}\n" +
		"{\"step_index\":1,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"content\":\"Done and reported to parent agent.\"}\n"
	if err := os.WriteFile(subagentPath, []byte(subagentJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	subTurn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"sub-1","transcriptPath":"`+subagentPath+`"}`)
	if subTurn == nil || !subTurn.IsSubagent {
		t.Fatalf("expected subagent transcript to be flagged, got %+v", subTurn)
	}

	// 2. Normal user conversation (even with a SessionStart SYSTEM_MESSAGE before USER_INPUT) is NOT a subagent
	userPath := filepath.Join(dir, "user.jsonl")
	userJSONL := "{\"step_index\":0,\"source\":\"SYSTEM\",\"type\":\"SYSTEM_MESSAGE\",\"content\":\"Welcome to the workspace.\"}\n" +
		"{\"step_index\":1,\"source\":\"USER_EXPLICIT\",\"type\":\"USER_INPUT\",\"content\":\"Fix the bug\"}\n" +
		"{\"step_index\":2,\"source\":\"MODEL\",\"type\":\"PLANNER_RESPONSE\",\"content\":\"Fixed the bug.\"}\n"
	if err := os.WriteFile(userPath, []byte(userJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	userTurn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"user-1","transcriptPath":"`+userPath+`"}`)
	if userTurn == nil || userTurn.IsSubagent {
		t.Fatalf("expected normal user transcript not to be flagged as subagent, got %+v", userTurn)
	}

	// 3. Explicit payload fields mark subagents across hooks
	for _, tc := range []struct {
		kind StopHookKind
		body string
	}{
		{HookAgyStop, `{"fullyIdle":true,"isSubagent":true,"lastAssistantMessage":"Done."}`},
		{HookAgyStop, `{"fullyIdle":true,"parentConversationId":"parent-1","lastAssistantMessage":"Done."}`},
		{HookClaudeStop, `{"hook_event_name":"SubagentStop","last_assistant_message":"Done."}`},
		{HookClaudeStop, `{"agent_id":"sub-42","last_assistant_message":"Done."}`},
	} {
		parsed := ParseStopHookInput(tc.kind, tc.body)
		if parsed == nil || !parsed.IsSubagent {
			t.Fatalf("expected %s payload %s to be flagged as subagent, got %+v", tc.kind, tc.body, parsed)
		}
	}

	// 4. Env opt-in helper
	if IsSubagentAllowedEnv(func(string) string { return "" }) {
		t.Fatalf("expected subagent speech disallowed by default")
	}
	if !IsSubagentAllowedEnv(func(k string) string {
		if k == "REX_VOICE_ALLOW_SUBAGENT" {
			return "1"
		}
		return ""
	}) {
		t.Fatalf("expected REX_VOICE_ALLOW_SUBAGENT=1 to allow subagent speech")
	}
	if !IsSubagentAllowedEnv(func(k string) string {
		if k == "REX_VOICE_ALLOW_WORKER" {
			return "true"
		}
		return ""
	}) {
		t.Fatalf("expected REX_VOICE_ALLOW_WORKER=true to allow subagent speech")
	}
}
