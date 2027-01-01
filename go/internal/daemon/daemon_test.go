package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/store"
	"github.com/enkelm/rex-voice/internal/types"
)

type fakeTTS struct{}

func (fakeTTS) Name() types.TtsBackendName         { return types.TtsSay }
func (fakeTTS) IsAvailable(_ context.Context) bool { return true }
func (fakeTTS) Status() types.TtsWorkerStatus      { return types.TtsWorkerStatus{Backend: types.TtsSay} }
func (fakeTTS) Unload(_ context.Context) error     { return nil }
func (fakeTTS) Synthesize(_ context.Context, _ string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	wav := audio.BuildWavBuffer(audio.GenerateSilencePCM(100, 24000, 1, 16), audio.WavFormat{SampleRate: 24000, NumChannels: 1, BitsPerSample: 16})
	if err := os.WriteFile(opts.OutputPath, wav, 0o644); err != nil {
		return types.SynthesizeResult{}, err
	}
	return types.SynthesizeResult{AudioPath: opts.OutputPath, DurationMs: 100, MimeType: "audio/wav", Backend: types.TtsSay}, nil
}

type fakePlayer struct {
	mu      sync.Mutex
	played  []string
	playing bool
}

func (f *fakePlayer) IsPlaying() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.playing
}
func (f *fakePlayer) Stop() {}
func (f *fakePlayer) Play(_ context.Context, p string, _ types.AudioPlayOptions) error {
	f.mu.Lock()
	f.played = append(f.played, p)
	f.mu.Unlock()
	return nil
}

type fakeRexProbe struct{ streaming bool }

func (f fakeRexProbe) GetSpeakerStatus(_ context.Context) (types.RexSpeakerStatus, error) {
	return types.RexSpeakerStatus{Available: true, Ready: true, Streaming: f.streaming, Device: "Rex Speaker"}, nil
}

type fakePresence struct{ active bool }

func (f fakePresence) GetStatus(_ context.Context, _ *types.DesktopPresenceOptions) (types.DesktopPresenceStatus, error) {
	return types.DesktopPresenceStatus{Available: true, Active: f.active, OnConsole: true, Reason: "active"}, nil
}

type fakeNotifier struct {
	mu   sync.Mutex
	sent []string
}

func (f *fakeNotifier) Name() string       { return "fake" }
func (f *fakeNotifier) IsConfigured() bool { return true }
func (f *fakeNotifier) Notify(_ context.Context, clip types.ClipRecord, _ types.NotifyOptions) types.NotifyResult {
	f.mu.Lock()
	f.sent = append(f.sent, clip.ID)
	f.mu.Unlock()
	return types.NotifyResult{Sent: true, StatusCode: 200}
}

func TestDaemonHTTPAndEngineFlow(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	cfg := config.Default(dir)
	cfg.Port = 0
	cfg.Mode = types.ModeAuto

	player := &fakePlayer{}
	notifier := &fakeNotifier{}
	eng := NewEngine(EngineDeps{
		Config:        cfg,
		Store:         st,
		TTS:           fakeTTS{},
		Player:        player,
		RexProbe:      fakeRexProbe{streaming: false},
		PresenceProbe: fakePresence{active: true},
		Notifier:      notifier,
	})
	defer eng.Shutdown(context.Background())

	srv := NewServer(eng, ServerOptions{Host: "127.0.0.1", Port: 0})
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = srv.Stop(context.Background()) }()

	cfg.Port = srv.Port()
	client := NewClient(cfg)

	ctx := context.Background()
	h := client.Health(ctx, 2*time.Second)
	if h == nil || !h.OK || h.Port != srv.Port() {
		t.Fatalf("unexpected health: %+v", h)
	}

	// Speak via HTTP
	res, err := client.Speak(ctx, types.SpeakRequest{
		Text:    "Tests passed cleanly.",
		Agent:   "claude",
		Source:  types.SourceMCP,
		BlockID: "pane-1",
		TurnKey: "turn-abc",
		Cue:     types.CueSuccess,
	})
	if err != nil {
		t.Fatalf("Speak failed: %v", err)
	}
	if res.Clip.ID == "" {
		t.Fatalf("expected clip ID")
	}
	eng.WaitForIdle()

	// Dedup same turnKey from Stop hook
	dedup, err := client.Speak(ctx, types.SpeakRequest{
		Text:    "Tests passed cleanly.",
		Agent:   "claude",
		Source:  types.SourceHook,
		BlockID: "pane-1",
		TurnKey: "turn-abc",
	})
	if err != nil || !dedup.Deduped || !dedup.Skipped {
		t.Fatalf("expected hook dedup, got %+v %v", dedup, err)
	}

	// Range audio streaming (206)
	req, _ := http.NewRequest(http.MethodGet, res.AudioURL, nil)
	req.Header.Set("Range", "bytes=0-15")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("expected 206 Partial Content, got %d", resp.StatusCode)
	}

	// RSS feed
	feedResp, err := http.Get(srv.BaseURL() + "/feed.xml")
	if err != nil {
		t.Fatal(err)
	}
	defer feedResp.Body.Close()
	if feedResp.StatusCode != http.StatusOK || !strings.Contains(feedResp.Header.Get("Content-Type"), "rss+xml") {
		t.Fatalf("unexpected feed response: %d %s", feedResp.StatusCode, feedResp.Header.Get("Content-Type"))
	}

	// Prompt ask + respond
	askRes, err := client.Ask(ctx, types.AskRequest{
		Question:  "Deploy now?",
		Choices:   []string{"Ship", "Hold"},
		TimeoutMs: 5000,
		Wait:      false,
	})
	if err != nil || askRes.Prompt.Status != types.PromptPending {
		t.Fatalf("Ask failed: %+v %v", askRes, err)
	}
	respMap, err := client.RespondPrompt(ctx, askRes.Prompt.ID, "Ship", "test")
	if err != nil {
		t.Fatalf("RespondPrompt failed: %v", err)
	}
	rawP, _ := json.Marshal(respMap["prompt"])
	if !strings.Contains(string(rawP), `"answer":"Ship"`) {
		t.Fatalf("unexpected prompt response: %s", rawP)
	}
}
