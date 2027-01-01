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
