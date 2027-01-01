package audio

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/enkelm/rex-voice/internal/types"
)

func TestGenerateCuesAndConcatWav(t *testing.T) {
	dir := t.TempDir()
	p1, err := ResolveCueAudioPath(types.CueSuccess, dir)
	if err != nil {
		t.Fatalf("ResolveCueAudioPath: %v", err)
	}
	p2, err := ResolveCueAudioPath(types.CueDone, dir)
	if err != nil {
		t.Fatalf("ResolveCueAudioPath: %v", err)
	}

	outPath := filepath.Join(dir, "merged.wav")
	res, err := ConcatWavFiles([]WavConcatItem{
		{Path: p1, PauseAfterMs: 100},
		{Path: p2},
	}, outPath)
	if err != nil {
		t.Fatalf("ConcatWavFiles: %v", err)
	}
	// 280ms + 100ms + 240ms = 620ms
	if res.DurationMs < 600 || res.DurationMs > 640 {
		t.Fatalf("unexpected merged duration: %dms", res.DurationMs)
	}

	raw, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	ms, ok := ParseWavDurationMs(raw, int64(len(raw)))
	if !ok || ms != res.DurationMs {
		t.Fatalf("ParseWavDurationMs mismatch: got %d (%v), want %d", ms, ok, res.DurationMs)
	}
}

func TestDesktopPresenceAndRexProbeParsers(t *testing.T) {
	mic := true
	st := EvaluateDesktopPresence(RawDesktopSignals{
		ScreenLocked: false,
		OnConsole:    true,
		MicInUse:     &mic,
	}, nil)
	if st.Active || st.Reason != "mic-in-use" {
		t.Fatalf("expected mic-in-use suppression, got %+v", st)
	}

	rexOut := "backend   coreaudio\nready     yes\ndevice    Rex Speaker\nowner     iphone-1 (streaming: yes)\nplaying   no\n"
	rs := ParseRexSpeakerStatus(rexOut)
	if !rs.Available || !rs.Ready || !rs.Streaming || rs.Device != "Rex Speaker" || rs.ClientID != "iphone-1" {
		t.Fatalf("unexpected rex speaker status: %+v", rs)
	}
}

func TestIsWorkerPaneEnv(t *testing.T) {
	lookupOf := func(m map[string]string) func(string) string {
		return func(k string) string { return m[k] }
	}

	if IsWorkerPaneEnv(lookupOf(map[string]string{})) {
		t.Fatalf("expected empty env not to be treated as worker pane")
	}
	if IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":    "4e8774ba7154ed7a78d02943",
		"REX_AGENT_NAME":      "spotify-alt",
		"REX_AGENT_KIND":      "agy",
		"REX_AGENT_LIFECYCLE": "persistent",
		"REX_AGENT_DEPTH":     "1",
	})) {
		t.Fatalf("expected persistent rex-agents session to be allowed to speak")
	}
	if !IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":    "ffd849d00fc48decb315aa39",
		"REX_AGENT_LIFECYCLE": "ephemeral",
	})) {
		t.Fatalf("expected ephemeral rex-agents worker to be suppressed")
	}
	if !IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID": "ffd849d00fc48decb315aa39",
	})) {
		t.Fatalf("expected unset-lifecycle rex-agents worker to be suppressed")
	}
	if !IsWorkerPaneEnv(lookupOf(map[string]string{"REX_AGENT_WORKER": "1"})) {
		t.Fatalf("expected REX_AGENT_WORKER=1 to be suppressed")
	}
	if IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":       "ffd849d00fc48decb315aa39",
		"REX_AGENT_LIFECYCLE":    "ephemeral",
		"REX_VOICE_ALLOW_WORKER": "1",
	})) {
		t.Fatalf("expected REX_VOICE_ALLOW_WORKER=1 to override suppression")
	}

	stateDir := t.TempDir()
	runID := "ffd849d00fc48decb315aa39"
	workerDir := filepath.Join(stateDir, "workers", runID)
	if err := os.MkdirAll(workerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if !IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":     runID,
		"REX_AGENT_LIFECYCLE":  "ephemeral",
		"REX_AGENTS_STATE_DIR": stateDir,
	})) {
		t.Fatalf("expected non-taken-over ephemeral worker to be suppressed")
	}
	if err := os.WriteFile(filepath.Join(workerDir, "taken_over"), []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":     runID,
		"REX_AGENT_LIFECYCLE":  "ephemeral",
		"REX_AGENTS_STATE_DIR": stateDir,
	})) {
		t.Fatalf("expected taken-over rex-agents worker to be allowed to speak")
	}
	if !IsWorkerPaneEnv(lookupOf(map[string]string{
		"REX_AGENT_RUN_ID":     "../taken_over",
		"REX_AGENT_LIFECYCLE":  "ephemeral",
		"REX_AGENTS_STATE_DIR": stateDir,
	})) {
		t.Fatalf("expected invalid run ID not to bypass suppression")
	}
}
