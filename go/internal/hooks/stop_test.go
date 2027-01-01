package hooks

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/types"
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

type fakeStopHookClient struct {
	ready     bool
	speakReqs []types.SpeakRequest
	cueReqs   []types.CueRequest
}

func (f *fakeStopHookClient) EnsureDaemon(context.Context, time.Duration) bool {
	return f.ready
}

func (f *fakeStopHookClient) Speak(_ context.Context, req types.SpeakRequest) (types.SpeakResponse, error) {
	f.speakReqs = append(f.speakReqs, req)
	return types.SpeakResponse{
		Clip: types.ClipRecord{ID: "clip-test", Text: req.Text},
	}, nil
}

func (f *fakeStopHookClient) PlayCue(_ context.Context, req types.CueRequest) (types.CueResponse, error) {
	f.cueReqs = append(f.cueReqs, req)
	return types.CueResponse{OK: true, Cue: req.Cue, Played: true, Sink: types.SinkLocal}, nil
}

func TestAgyAdapterExtractsSendMessageReportAndSiblingFullTranscript(t *testing.T) {
	dir := t.TempDir()
	tp := filepath.Join(dir, "transcript.jsonl")
	fullTp := filepath.Join(dir, "transcript_full.jsonl")

	// Mirrors real Antigravity transcript.jsonl where tool_calls.args.Message is JSON-quoted and truncated.
	summaryJSONL := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-42 priority=HIGH content=Audit hooks"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"\"parent-conv-42\"","Message":"\"All 14 hook tests passed after refactoring.\n<truncated 120 bytes>"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Done and reported to parent agent."}`,
	}, "\n")
	fullJSONL := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T15:35:50Z sender=parent-conv-42 priority=HIGH content=Audit hooks"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"parent-conv-42","Message":"All 14 hook tests passed after refactoring. Zero regressions in Go or TypeScript."}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Done and reported to parent agent."}`,
	}, "\n")
	if err := os.WriteFile(tp, []byte(summaryJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fullTp, []byte(fullJSONL), 0o644); err != nil {
		t.Fatal(err)
	}

	turn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"sub-9","transcriptPath":"`+tp+`"}`)
	if turn == nil || !turn.IsSubagent || turn.Subagent == nil {
		t.Fatalf("expected subagent turn, got %+v", turn)
	}
	if turn.Subagent.DetectedBy != "agy-transcript" || turn.Subagent.ParentID != "parent-conv-42" {
		t.Fatalf("unexpected subagent metadata: %+v", turn.Subagent)
	}
	wantReport := "All 14 hook tests passed after refactoring. Zero regressions in Go or TypeScript."
	if turn.Subagent.ReportText != wantReport {
		t.Fatalf("ReportText = %q, want %q", turn.Subagent.ReportText, wantReport)
	}
	if turn.EffectiveText() != wantReport {
		t.Fatalf("EffectiveText = %q, want %q", turn.EffectiveText(), wantReport)
	}

	// Distinct reportText with the same lukewarm final stub produces a distinct TurnKey.
	otherDir := t.TempDir()
	otherTp := filepath.Join(otherDir, "transcript.jsonl")
	otherJSONL := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"[Message] sender=parent-conv-42 content=Task 2"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"\"parent-conv-42\"","Message":"\"Second report body.\n<truncated 12 bytes>"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Done and reported to parent agent."}`,
	}, "\n")
	if err := os.WriteFile(otherTp, []byte(otherJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	otherTurn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"sub-9","transcriptPath":"`+otherTp+`"}`)
	if otherTurn == nil || otherTurn.Subagent == nil || otherTurn.Subagent.ReportText != "Second report body." {
		t.Fatalf("expected cleaned truncated fallback report without transcript_full.jsonl, got %+v", otherTurn)
	}
	if otherTurn.TurnKey == turn.TurnKey {
		t.Fatalf("expected distinct TurnKey for different send_message reports")
	}

	// Multi-turn boundary: stale send_message from turn 1 is ignored on turn 2.
	multiTp := filepath.Join(dir, "multi.jsonl")
	multiJSONL := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"[Message] sender=parent-conv-42 content=Turn 1"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"parent-conv-42","Message":"Turn 1 report"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Sent turn 1."}`,
		`{"step_index":3,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"[Message] sender=parent-conv-42 content=Turn 2"}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Turn 2 direct reply."}`,
	}, "\n")
	if err := os.WriteFile(multiTp, []byte(multiJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	multiTurn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"sub-multi","transcriptPath":"`+multiTp+`"}`)
	if multiTurn == nil || !multiTurn.IsSubagent || multiTurn.Subagent.ReportText != "" {
		t.Fatalf("expected turn 2 without send_message to have empty ReportText, got %+v", multiTurn)
	}
	if multiTurn.EffectiveText() != "Turn 2 direct reply." {
		t.Fatalf("EffectiveText = %q, want Turn 2 direct reply.", multiTurn.EffectiveText())
	}

	// Normal parent conversation calling send_message to a child is NOT a subagent and keeps its own reply.
	parentTp := filepath.Join(dir, "parent.jsonl")
	parentJSONL := strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"Spin up a subagent"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"child-1","Message":"Delegated prompt"}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Subagent is running."}`,
	}, "\n")
	if err := os.WriteFile(parentTp, []byte(parentJSONL), 0o644); err != nil {
		t.Fatal(err)
	}
	parentTurn := ParseStopHookInput(HookAgyStop, `{"fullyIdle":true,"conversationId":"parent-1","transcriptPath":"`+parentTp+`"}`)
	if parentTurn == nil || parentTurn.IsSubagent || parentTurn.EffectiveText() != "Subagent is running." {
		t.Fatalf("expected normal parent turn to stay non-subagent with its own reply, got %+v", parentTurn)
	}
}

func TestHarnessAdaptersClaudeCodexAndPi(t *testing.T) {
	dir := t.TempDir()

	// Claude sidechain transcript + agent_transcript_path + cwd fallback
	claudeSidechain := filepath.Join(dir, "claude-sub.jsonl")
	if err := os.WriteFile(claudeSidechain, []byte(strings.Join([]string{
		`{"isSidechain":true,"cwd":"/tmp/claude-proj","type":"user","message":{"role":"user","content":"Check docs"}}`,
		`{"isSidechain":true,"cwd":"/tmp/claude-proj","type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Docs checked."}]}}`,
	}, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	claudeTurn := ParseStopHookInput(HookClaudeStop, `{"session_id":"c1","agent_transcript_path":"`+claudeSidechain+`"}`)
	if claudeTurn == nil || !claudeTurn.IsSubagent || claudeTurn.Subagent.DetectedBy != "claude-sidechain" || claudeTurn.Cwd != "/tmp/claude-proj" {
		t.Fatalf("unexpected claude sidechain turn: %+v", claudeTurn)
	}

	// Claude normal main-chain transcript is NOT flagged
	claudeMain := filepath.Join(dir, "claude-main.jsonl")
	if err := os.WriteFile(claudeMain, []byte(`{"isSidechain":false,"type":"assistant","message":{"role":"assistant","content":"Main reply."}}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	claudeMainTurn := ParseStopHookInput(HookClaudeStop, `{"session_id":"c2","transcript_path":"`+claudeMain+`"}`)
	if claudeMainTurn == nil || claudeMainTurn.IsSubagent {
		t.Fatalf("expected claude main transcript not to be subagent: %+v", claudeMainTurn)
	}

	// Codex subagent rollout JSONL via session_meta.payload.source.subagent
	codexSub := filepath.Join(dir, "codex-sub.jsonl")
	if err := os.WriteFile(codexSub, []byte(strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"t-sub","cwd":"/tmp/codex-proj","source":{"subagent":{"thread_spawn":{"parent_thread_id":"t-parent","agent_role":"reviewer"}}}}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"Review finished."}}`,
	}, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	codexTurn := ParseStopHookInput(HookCodexStop, `{"thread_id":"t-sub","rollout_path":"`+codexSub+`"}`)
	if codexTurn == nil || !codexTurn.IsSubagent || codexTurn.Subagent.DetectedBy != "codex-session-meta" ||
		codexTurn.Subagent.ParentID != "t-parent" || codexTurn.Subagent.Role != "reviewer" || codexTurn.Cwd != "/tmp/codex-proj" {
		t.Fatalf("unexpected codex subagent turn: %+v", codexTurn)
	}

	// Codex user CLI fork (source="cli", forked_from_id set) is NOT falsely flagged as subagent
	codexFork := filepath.Join(dir, "codex-fork.jsonl")
	if err := os.WriteFile(codexFork, []byte(strings.Join([]string{
		`{"type":"session_meta","payload":{"id":"t-fork","cwd":"/tmp/codex-proj","source":"cli","forked_from_id":"t-orig"}}`,
		`{"type":"event_msg","payload":{"type":"agent_message","message":"Forked reply."}}`,
	}, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	codexForkTurn := ParseStopHookInput(HookCodexStop, `{"thread_id":"t-fork","rollout_path":"`+codexFork+`"}`)
	if codexForkTurn == nil || codexForkTurn.IsSubagent {
		t.Fatalf("expected codex CLI user fork not to be flagged as subagent: %+v", codexForkTurn)
	}

	// Pi interactive /fork session with parentSession is NOT falsely flagged as subagent, and extracts cwd
	piFork := filepath.Join(dir, "pi-fork.jsonl")
	if err := os.WriteFile(piFork, []byte(strings.Join([]string{
		`{"type":"session","version":3,"id":"p-fork","cwd":"/tmp/pi-proj","parentSession":"/tmp/parent.jsonl"}`,
		`{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Pi forked reply."}]}}`,
	}, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}
	piTurn := ParseStopHookInput(HookPiStop, `{"session_id":"p-fork","transcript_path":"`+piFork+`"}`)
	if piTurn == nil || piTurn.IsSubagent || piTurn.Cwd != "/tmp/pi-proj" {
		t.Fatalf("expected pi forked session not to be flagged as subagent and to inherit session cwd: %+v", piTurn)
	}
}

func TestSharedSubagentPolicyAndRunStopHookModes(t *testing.T) {
	dir := t.TempDir()
	tp := filepath.Join(dir, "transcript.jsonl")
	subJSONL := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"[Message] sender=parent-1 content=Run audit"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"send_message","args":{"Recipient":"parent-1","Message":"Audit passed with zero issues."}}]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Done and reported to parent agent."}`,
	}, "\n")
	if err := os.WriteFile(tp, []byte(subJSONL), 0o644); err != nil {
		t.Fatal(err)
	}

	envOf := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}
	stdinBody := `{"fullyIdle":true,"conversationId":"sub-1","cwd":"` + dir + `","transcriptPath":"` + tp + `"}`
	cfg := config.Default(t.TempDir())

	// Explicit REX_VOICE_SUBAGENT_MODE overrides legacy REX_VOICE_ALLOW_SUBAGENT.
	if got := ResolveSubagentPolicy(envOf(map[string]string{
		"REX_VOICE_SUBAGENT_MODE":  "suppress",
		"REX_VOICE_ALLOW_SUBAGENT": "1",
	})); got != SubagentSuppress {
		t.Fatalf("expected explicit suppress to win, got %q", got)
	}

	// 1. Default suppress
	client := &fakeStopHookClient{ready: true}
	res := RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &stdinBody,
		LookupEnv: envOf(map[string]string{}),
		Config:    &cfg,
		Client:    client,
	})
	if res.Spoken || res.Cued || res.Reason != "subagent" || len(client.speakReqs) != 0 || len(client.cueReqs) != 0 {
		t.Fatalf("unexpected default suppress result: %+v", res)
	}

	// 2. Cue mode plays "done" earcon for subagent
	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &stdinBody,
		LookupEnv: envOf(map[string]string{"REX_VOICE_SUBAGENT_MODE": "cue", "REX_BLOCK": "pane-7"}),
		Config:    &cfg,
		Client:    client,
	})
	if res.Spoken || !res.Cued || res.Reason != "subagent-cue" || len(client.cueReqs) != 1 || client.cueReqs[0].Cue != types.CueDone || client.cueReqs[0].BlockID != "pane-7" {
		t.Fatalf("unexpected subagent cue result: %+v (cues=%+v)", res, client.cueReqs)
	}

	// 3. Cue mode on worker pane also plays "done" cue, but skips non-idle turns
	notIdle := `{"fullyIdle":false,"lastAssistantMessage":"Working..."}`
	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &notIdle,
		LookupEnv: envOf(map[string]string{"REX_AGENT_WORKER": "1", "REX_VOICE_SUBAGENT_MODE": "cue"}),
		Config:    &cfg,
		Client:    client,
	})
	if res.Cued || len(client.cueReqs) != 0 {
		t.Fatalf("expected non-idle worker turn not to play cue: %+v", res)
	}

	workerIdle := `{"fullyIdle":true,"cwd":"` + dir + `","lastAssistantMessage":"Worker finished."}`
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &workerIdle,
		LookupEnv: envOf(map[string]string{"REX_AGENT_WORKER": "1", "REX_VOICE_SUBAGENT_MODE": "cue"}),
		Config:    &cfg,
		Client:    client,
	})
	if !res.Cued || res.Reason != "worker-pane-cue" || len(client.cueReqs) != 1 {
		t.Fatalf("expected idle worker turn in cue mode to play done cue: %+v", res)
	}

	// 4. Speak mode speaks the substantive send_message report instead of the lukewarm stub
	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &stdinBody,
		LookupEnv: envOf(map[string]string{"REX_VOICE_SUBAGENT_MODE": "speak"}),
		Config:    &cfg,
		Client:    client,
	})
	if !res.Spoken || len(client.speakReqs) != 1 || client.speakReqs[0].Text != "Audit passed with zero issues." {
		t.Fatalf("expected speak mode to use send_message reportText, got res=%+v reqs=%+v", res, client.speakReqs)
	}

	// 5. Global config.json audio.subagentMode and audio.subagentCue apply when env is unset
	cfgWithCue := cfg
	cfgWithCue.Audio.SubagentMode = types.SubagentModeCue
	cfgWithCue.Audio.SubagentCue = types.CueSuccess
	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &stdinBody,
		LookupEnv: envOf(map[string]string{}),
		Config:    &cfgWithCue,
		Client:    client,
	})
	if !res.Cued || len(client.cueReqs) != 1 || client.cueReqs[0].Cue != types.CueSuccess {
		t.Fatalf("expected global config cue=success to apply, got res=%+v cues=%+v", res, client.cueReqs)
	}

	// 6. Project .rex-voice.json subagentMode/subagentCue overrides global config, and env overrides project
	projDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(projDir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, config.ProjectConfigFileName), []byte(`{"subagentMode":"cue","subagentCue":"info"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	projStdin := `{"fullyIdle":true,"conversationId":"sub-proj","cwd":"` + projDir + `","transcriptPath":"` + tp + `"}`
	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &projStdin,
		LookupEnv: envOf(map[string]string{}),
		Config:    &cfg,
		Client:    client,
	})
	if !res.Cued || len(client.cueReqs) != 1 || client.cueReqs[0].Cue != types.CueInfo {
		t.Fatalf("expected project subagentMode=cue subagentCue=info to override global suppress, got res=%+v cues=%+v", res, client.cueReqs)
	}

	client = &fakeStopHookClient{ready: true}
	res = RunStopHookWithOptions(context.Background(), HookAgyStop, RunStopHookOptions{
		StdinText: &projStdin,
		LookupEnv: envOf(map[string]string{"REX_VOICE_SUBAGENT_MODE": "speak"}),
		Config:    &cfg,
		Client:    client,
	})
	if !res.Spoken || len(client.speakReqs) != 1 {
		t.Fatalf("expected env REX_VOICE_SUBAGENT_MODE=speak to override project cue, got res=%+v", res)
	}
}
