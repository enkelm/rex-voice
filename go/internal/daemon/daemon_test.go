package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/store"
	"github.com/enkelm/rex-voice/internal/types"
)

type synthCall struct {
	text       string
	voice      string
	outputPath string
}

type fakeTTS struct {
	mu      sync.Mutex
	calls   []synthCall
	failErr error
}

func (f *fakeTTS) Name() types.TtsBackendName         { return types.TtsSay }
func (f *fakeTTS) IsAvailable(_ context.Context) bool { return true }
func (f *fakeTTS) Status() types.TtsWorkerStatus      { return types.TtsWorkerStatus{Backend: types.TtsSay} }
func (f *fakeTTS) Unload(_ context.Context) error     { return nil }
func (f *fakeTTS) Synthesize(_ context.Context, text string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	f.mu.Lock()
	f.calls = append(f.calls, synthCall{text: text, voice: opts.Voice, outputPath: opts.OutputPath})
	failErr := f.failErr
	f.mu.Unlock()
	if failErr != nil {
		return types.SynthesizeResult{}, failErr
	}
	wav := audio.BuildWavBuffer(audio.GenerateSilencePCM(100, 24000, 1, 16), audio.WavFormat{SampleRate: 24000, NumChannels: 1, BitsPerSample: 16})
	if err := os.WriteFile(opts.OutputPath, wav, 0o644); err != nil {
		return types.SynthesizeResult{}, err
	}
	return types.SynthesizeResult{AudioPath: opts.OutputPath, DurationMs: 100, MimeType: "audio/wav", Backend: types.TtsSay}, nil
}

func (f *fakeTTS) lastCall() synthCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.calls) == 0 {
		return synthCall{}
	}
	return f.calls[len(f.calls)-1]
}

type fakePlayer struct {
	mu      sync.Mutex
	played  []string
	opts    []types.AudioPlayOptions
	playing bool
}

func (f *fakePlayer) IsPlaying() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.playing
}
func (f *fakePlayer) Stop() {}
func (f *fakePlayer) Play(_ context.Context, p string, opts types.AudioPlayOptions) error {
	f.mu.Lock()
	f.played = append(f.played, p)
	f.opts = append(f.opts, opts)
	f.mu.Unlock()
	return nil
}

func (f *fakePlayer) lastOpts() types.AudioPlayOptions {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.opts) == 0 {
		return types.AudioPlayOptions{}
	}
	return f.opts[len(f.opts)-1]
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
		TTS:           &fakeTTS{},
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

func TestDaemonProjectConfigOverrides(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	cfg := config.Default(dir)
	cfg.Port = 0
	cfg.Mode = types.ModeAuto
	cfg.Audio.AnnounceSource = "never"

	tts := &fakeTTS{}
	player := &fakePlayer{}
	notifier := &fakeNotifier{}
	eng := NewEngine(EngineDeps{
		Config:        cfg,
		Store:         st,
		TTS:           tts,
		Player:        player,
		RexProbe:      fakeRexProbe{streaming: false},
		PresenceProbe: fakePresence{active: false},
		Notifier:      notifier,
	})
	defer eng.Shutdown(context.Background())

	// Create a project directory with .rex-voice.json and a nested subdir.
	projRoot := filepath.Join(t.TempDir(), "my-app")
	projSub := filepath.Join(projRoot, "pkg", "api")
	if err := os.MkdirAll(projSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(projRoot, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	projJSON := `{
		"mode": "on",
		"voice": "fantine",
		"agentVoices": { "claude": "cosette" },
		"cue": "done",
		"pronunciations": { "k8s": "Kubernetes", "rex-voice": "rex voice" },
		"persistRawText": false
	}`
	if err := os.WriteFile(filepath.Join(projRoot, config.ProjectConfigFileName), []byte(projJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	// 1. Project mode=on overrides global auto+away, voice uses agentVoices[claude],
	//    cue=done prepends cue (duration > 100ms), pronunciations applied to TTS, rawText stripped.
	res, err := eng.Speak(ctx, types.SpeakRequest{
		Text:    "Deployed rex-voice to k8s.",
		RawText: "SECRET RAW PROMPT TEXT",
		Agent:   "claude",
		Source:  types.SourceHook,
		Cwd:     projSub,
	})
	if err != nil {
		t.Fatalf("Speak failed: %v", err)
	}
	eng.WaitForIdle()

	stored := st.Get(res.Clip.ID)
	if stored == nil {
		t.Fatalf("expected stored clip")
	}
	if stored.Status != types.StatusPlayed || stored.Sink != types.SinkLocal {
		t.Fatalf("expected project mode=on to play locally, got status=%s sink=%s", stored.Status, stored.Sink)
	}
	if stored.Voice != "cosette" {
		t.Fatalf("expected project agentVoices[claude]=cosette, got %q", stored.Voice)
	}
	if stored.RawText != "" {
		t.Fatalf("expected persistRawText=false to strip rawText, got %q", stored.RawText)
	}
	if stored.DurationMs == nil || *stored.DurationMs <= 100 {
		t.Fatalf("expected project cue=done to be concatenated (duration > 100ms), got %v", stored.DurationMs)
	}
	last := tts.lastCall()
	if last.text != "Deployed rex voice to Kubernetes." || last.voice != "cosette" {
		t.Fatalf("unexpected TTS synthesis call: %+v", last)
	}

	// 2. Project default voice applies for agents not in project agentVoices; segments also get pronunciations.
	segRes, err := eng.Speak(ctx, types.SpeakRequest{
		Agent:    "codex",
		Source:   types.SourceMCP,
		Cwd:      projSub,
		Autoplay: types.BoolPtr(false),
		Segments: []types.SpeechSegment{
			{Text: "Checking k8s cluster."},
		},
	})
	if err != nil {
		t.Fatalf("segment Speak failed: %v", err)
	}
	if segRes.Clip.Voice != "fantine" {
		t.Fatalf("expected project default voice fantine, got %q", segRes.Clip.Voice)
	}
	if got := tts.lastCall(); got.text != "Checking Kubernetes cluster." || got.voice != "fantine" {
		t.Fatalf("unexpected segment TTS call: %+v", got)
	}

	// 3. Pane override beats project mode; forceSpeak beats pane override.
	eng.SetMode(types.ModeOff, "pane-quiet")
	skipped, err := eng.Speak(ctx, types.SpeakRequest{
		Text:    "Should skip",
		Agent:   "claude",
		Source:  types.SourceHook,
		BlockID: "pane-quiet",
		Cwd:     projSub,
	})
	if err != nil || !skipped.Skipped || skipped.Reason != "mode-off" {
		t.Fatalf("expected pane mode=off to beat project mode=on, got %+v %v", skipped, err)
	}

	forced, err := eng.Speak(ctx, types.SpeakRequest{
		Text:       "Must play",
		Agent:      "claude",
		Source:     types.SourceHook,
		BlockID:    "pane-quiet",
		Cwd:        projSub,
		ForceSpeak: true,
	})
	if err != nil || forced.Skipped {
		t.Fatalf("expected forceSpeak to beat pane mode=off, got %+v %v", forced, err)
	}
	eng.WaitForIdle()
	if c := st.Get(forced.Clip.ID); c == nil || c.Sink != types.SinkLocal {
		t.Fatalf("expected forced clip to play locally, got %+v", c)
	}

	// 4. PlayCue honors project mode=on when global is auto+away, and pane off overrides it.
	cueOk, err := eng.PlayCue(ctx, types.CueRequest{Cue: types.CueInfo, Cwd: projSub})
	if err != nil || !cueOk.Played || cueOk.Sink != types.SinkLocal {
		t.Fatalf("expected PlayCue to play via project mode=on, got %+v %v", cueOk, err)
	}
	cueOff, err := eng.PlayCue(ctx, types.CueRequest{Cue: types.CueInfo, BlockID: "pane-quiet", Cwd: projSub})
	if err != nil || cueOff.Played || cueOff.Reason != "mode-off" {
		t.Fatalf("expected pane override to block PlayCue, got %+v %v", cueOff, err)
	}

	// 5. Failed clip also strips rawText when persistRawText=false.
	tts.mu.Lock()
	tts.failErr = errors.New("synth boom")
	tts.mu.Unlock()
	_, err = eng.Speak(ctx, types.SpeakRequest{
		Text:    "Will fail",
		RawText: "DO NOT PERSIST",
		Agent:   "claude",
		Source:  types.SourceMCP,
		Cwd:     projSub,
	})
	if err == nil {
		t.Fatalf("expected synth error")
	}
	failedClips := st.List(store.ClipListFilter{Statuses: []types.ClipStatus{types.StatusFailed}})
	if len(failedClips) == 0 || failedClips[0].RawText != "" {
		t.Fatalf("expected failed clip to have empty rawText, got %+v", failedClips)
	}
}

func TestDuckOtherAudioRoutingAndConfig(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	cfg := config.Default(dir)
	cfg.Mode = types.ModeOn
	player := &fakePlayer{}
	rexProbe := &fakeRexProbe{streaming: false}
	eng := NewEngine(EngineDeps{
		ConfigPtr:     &cfg,
		Store:         st,
		TTS:           &fakeTTS{},
		Player:        player,
		RexProbe:      rexProbe,
		PresenceProbe: fakePresence{active: true},
		Notifier:      &fakeNotifier{},
	})
	defer eng.Shutdown(context.Background())

	ctx := context.Background()

	// 1. Default local playback passes duckLevel 0.25.
	if _, err := eng.Speak(ctx, types.SpeakRequest{Text: "Local default duck", Agent: "claude", Source: types.SourceMCP}); err != nil {
		t.Fatal(err)
	}
	eng.WaitForIdle()
	if got := player.lastOpts(); got.DuckLevel == nil || *got.DuckLevel != 0.25 {
		t.Fatalf("expected default duckLevel 0.25, got %+v", got.DuckLevel)
	}

	// 2. Updating duckLevel via UpdateConfig applies immediately.
	eng.UpdateConfig(types.ConfigUpdatePatch{
		Audio: &types.AudioConfigPatch{DuckLevel: types.Float64Ptr(0.1)},
	})
	if _, err := eng.Speak(ctx, types.SpeakRequest{Text: "Local strong duck", Agent: "claude", Source: types.SourceMCP}); err != nil {
		t.Fatal(err)
	}
	eng.WaitForIdle()
	if got := player.lastOpts(); got.DuckLevel == nil || *got.DuckLevel != 0.1 {
		t.Fatalf("expected updated duckLevel 0.1, got %+v", got.DuckLevel)
	}

	// 3. Disabling duckOtherAudio omits duckLevel.
	eng.UpdateConfig(types.ConfigUpdatePatch{
		Audio: &types.AudioConfigPatch{DuckOtherAudio: types.BoolPtr(false)},
	})
	if _, err := eng.Speak(ctx, types.SpeakRequest{Text: "Local no duck", Agent: "claude", Source: types.SourceMCP}); err != nil {
		t.Fatal(err)
	}
	eng.WaitForIdle()
	if got := player.lastOpts(); got.DuckLevel != nil {
		t.Fatalf("expected nil duckLevel when disabled, got %v", *got.DuckLevel)
	}

	// 4. Rex Speaker playback omits duckLevel even when duckOtherAudio is true.
	eng.UpdateConfig(types.ConfigUpdatePatch{
		Audio: &types.AudioConfigPatch{DuckOtherAudio: types.BoolPtr(true), DuckLevel: types.Float64Ptr(0.2)},
	})
	rexProbe.streaming = true
	if _, err := eng.Speak(ctx, types.SpeakRequest{Text: "Remote no duck", Agent: "claude", Source: types.SourceMCP}); err != nil {
		t.Fatal(err)
	}
	eng.WaitForIdle()
	if got := player.lastOpts(); got.Device != "Rex Speaker" || got.DuckLevel != nil {
		t.Fatalf("expected Rex Speaker without ducking, got device=%q duckLevel=%v", got.Device, got.DuckLevel)
	}
}
