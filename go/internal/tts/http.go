package tts

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/types"
)

func resolveSpeechEndpoint(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if strings.HasSuffix(trimmed, "/audio/speech") {
		return trimmed
	}
	if strings.HasSuffix(trimmed, "/v1") {
		return trimmed + "/audio/speech"
	}
	return trimmed + "/v1/audio/speech"
}

type HttpTtsAdapter struct {
	cfg     *types.TtsConfig
	timeout time.Duration

	mu         sync.Mutex
	lastUsedAt string
}

func NewHttpTtsAdapter(cfg *types.TtsConfig) *HttpTtsAdapter {
	return &HttpTtsAdapter{
		cfg:     cfg,
		timeout: 30 * time.Second,
	}
}

func (h *HttpTtsAdapter) Name() types.TtsBackendName { return types.TtsHttp }

func (h *HttpTtsAdapter) IsAvailable(_ context.Context) bool {
	return strings.TrimSpace(h.cfg.HTTPURL) != ""
}

func (h *HttpTtsAdapter) Synthesize(ctx context.Context, text string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	baseURL := strings.TrimSpace(h.cfg.HTTPURL)
	if baseURL == "" {
		return types.SynthesizeResult{}, fmt.Errorf("HTTP TTS backend is not configured (missing tts.httpUrl)")
	}
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return types.SynthesizeResult{}, fmt.Errorf("cannot synthesize empty text")
	}

	model := strings.TrimSpace(h.cfg.HTTPModel)
	if model == "" {
		model = "kokoro"
	}
	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = strings.TrimSpace(h.cfg.DefaultVoice)
	}
	if voice == "" {
		voice = "alloy"
	}

	bodyBytes, _ := json.Marshal(map[string]any{
		"model":           model,
		"input":           cleaned,
		"voice":           voice,
		"response_format": "wav",
	})

	cctx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodPost, resolveSpeechEndpoint(baseURL), bytes.NewReader(bodyBytes))
	if err != nil {
		return types.SynthesizeResult{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	if key := strings.TrimSpace(h.cfg.HTTPAPIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return types.SynthesizeResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return types.SynthesizeResult{}, fmt.Errorf("HTTP TTS request failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return types.SynthesizeResult{}, err
	}
	mimeType := strings.ToLower(strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0]))
	if mimeType == "" {
		mimeType = "audio/wav"
	}
	if strings.Contains(mimeType, "wav") {
		raw = audio.FixWavHeader(raw)
	}

	if err := os.MkdirAll(filepath.Dir(opts.OutputPath), 0o755); err != nil {
		return types.SynthesizeResult{}, err
	}
	if err := os.WriteFile(opts.OutputPath, raw, 0o644); err != nil {
		return types.SynthesizeResult{}, err
	}

	h.mu.Lock()
	h.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	h.mu.Unlock()

	return types.SynthesizeResult{
		AudioPath:  opts.OutputPath,
		DurationMs: audio.ProbeAudioDurationMs(opts.OutputPath),
		MimeType:   mimeType,
		Backend:    types.TtsHttp,
	}, nil
}

func (h *HttpTtsAdapter) Status() types.TtsWorkerStatus {
	h.mu.Lock()
	last := h.lastUsedAt
	h.mu.Unlock()
	return types.TtsWorkerStatus{
		Backend:    types.TtsHttp,
		Warm:       false,
		RSSBytes:   0,
		LastUsedAt: last,
	}
}

func (h *HttpTtsAdapter) Unload(_ context.Context) error { return nil }
