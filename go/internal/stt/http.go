package stt

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

func ResolveTranscriptionEndpoint(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if strings.HasSuffix(trimmed, "/transcriptions") {
		return trimmed
	}
	if strings.HasSuffix(trimmed, "/v1") {
		return trimmed + "/audio/transcriptions"
	}
	return trimmed + "/v1/audio/transcriptions"
}

func defaultFilenameForMime(mimeType string) string {
	base := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch {
	case strings.Contains(base, "mpeg"), strings.Contains(base, "mp3"):
		return "audio.mp3"
	case strings.Contains(base, "mp4"), strings.Contains(base, "m4a"):
		return "audio.m4a"
	case strings.Contains(base, "webm"):
		return "audio.webm"
	case strings.Contains(base, "ogg"), strings.Contains(base, "opus"):
		return "audio.ogg"
	case strings.Contains(base, "flac"):
		return "audio.flac"
	default:
		return "audio.wav"
	}
}

func parseTranscriptPayload(rawText, contentType, fallbackLang string) (text, lang string, durationMs *int) {
	trimmed := strings.TrimSpace(rawText)
	looksJSON := strings.Contains(strings.ToLower(contentType), "json") || strings.HasPrefix(trimmed, "{")
	if looksJSON {
		var parsed struct {
			Text       *string  `json:"text"`
			Language   string   `json:"language"`
			Duration   *float64 `json:"duration"`
			DurationMs *float64 `json:"durationMs"`
			DurationMS *float64 `json:"duration_ms"`
		}
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil && parsed.Text != nil {
			lang = strings.TrimSpace(parsed.Language)
			if lang == "" {
				lang = fallbackLang
			}
			if parsed.DurationMs != nil {
				v := int(math.Round(*parsed.DurationMs))
				durationMs = &v
			} else if parsed.DurationMS != nil {
				v := int(math.Round(*parsed.DurationMS))
				durationMs = &v
			} else if parsed.Duration != nil {
				v := int(math.Round(*parsed.Duration * 1000.0))
				durationMs = &v
			}
			return strings.TrimSpace(*parsed.Text), lang, durationMs
		}
	}
	return trimmed, fallbackLang, nil
}

func writeMultipartAudioField(w *multipart.Writer, filename, mimeType string, data []byte) error {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename="%s"`, strings.ReplaceAll(filename, `"`, `_`)))
	h.Set("Content-Type", mimeType)
	part, err := w.CreatePart(h)
	if err != nil {
		return err
	}
	_, err = part.Write(data)
	return err
}

type HttpSttAdapter struct {
	cfg     *types.SttConfig
	timeout time.Duration

	mu         sync.Mutex
	lastUsedAt string
}

func NewHttpSttAdapter(cfg *types.SttConfig) *HttpSttAdapter {
	return &HttpSttAdapter{
		cfg:     cfg,
		timeout: 60 * time.Second,
	}
}

func (h *HttpSttAdapter) Name() types.SttBackendName { return types.SttHttp }

func (h *HttpSttAdapter) IsAvailable(_ context.Context) bool {
	return strings.TrimSpace(h.cfg.HTTPURL) != ""
}

func (h *HttpSttAdapter) Transcribe(ctx context.Context, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	baseURL := strings.TrimSpace(h.cfg.HTTPURL)
	if baseURL == "" {
		return types.TranscribeResult{}, fmt.Errorf("HTTP STT backend is not configured (missing stt.httpUrl)")
	}
	if len(audioBytes) == 0 {
		return types.TranscribeResult{}, fmt.Errorf("cannot transcribe empty audio buffer")
	}

	mimeType := strings.TrimSpace(opts.MimeType)
	if mimeType == "" {
		mimeType = "audio/wav"
	}
	filename := strings.TrimSpace(opts.Filename)
	if filename == "" {
		filename = defaultFilenameForMime(mimeType)
	}
	lang := strings.TrimSpace(opts.Language)
	if lang == "" {
		lang = strings.TrimSpace(h.cfg.Language)
	}
	model := strings.TrimSpace(h.cfg.HTTPModel)
	if model == "" {
		model = "whisper-1"
	}

	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	if err := writeMultipartAudioField(w, filename, mimeType, audioBytes); err != nil {
		return types.TranscribeResult{}, err
	}
	_ = w.WriteField("model", model)
	if lang != "" {
		_ = w.WriteField("language", lang)
	}
	if p := strings.TrimSpace(opts.Prompt); p != "" {
		_ = w.WriteField("prompt", p)
	}
	_ = w.Close()

	cctx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodPost, ResolveTranscriptionEndpoint(baseURL), &body)
	if err != nil {
		return types.TranscribeResult{}, err
	}
	req.Header.Set("Content-Type", w.FormDataContentType())
	if key := strings.TrimSpace(h.cfg.HTTPAPIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return types.TranscribeResult{}, err
	}
	defer resp.Body.Close()

	rawBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errTxt := strings.TrimSpace(string(rawBytes))
		if len(errTxt) > 300 {
			errTxt = errTxt[:300]
		}
		return types.TranscribeResult{}, fmt.Errorf("HTTP STT request failed (%d): %s", resp.StatusCode, errTxt)
	}

	text, outLang, durMs := parseTranscriptPayload(string(rawBytes), resp.Header.Get("Content-Type"), lang)
	h.mu.Lock()
	h.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	h.mu.Unlock()

	return types.TranscribeResult{
		Text:       text,
		Language:   outLang,
		DurationMs: durMs,
		Backend:    types.SttHttp,
	}, nil
}

func (h *HttpSttAdapter) Status() types.SttWorkerStatus {
	h.mu.Lock()
	last := h.lastUsedAt
	h.mu.Unlock()
	return types.SttWorkerStatus{
		Backend:    types.SttHttp,
		Warm:       false,
		RSSBytes:   0,
		LastUsedAt: last,
	}
}

func (h *HttpSttAdapter) Unload(_ context.Context) error { return nil }
