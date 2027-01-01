package stt

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/enkelm/rex-voice/internal/tts"
	"github.com/enkelm/rex-voice/internal/types"
)

type localSpec struct {
	mode    string // "server" | "cli"
	kind    string // "whisper-server" | "whisper-cli" | "mlx_whisper"
	command string
	args    []string
}

type LocalWhisperSttAdapter struct {
	cfg            *types.SttConfig
	startupTimeout time.Duration
	requestTimeout time.Duration
	shutdownGrace  time.Duration

	mu                  sync.Mutex
	cmd                 *exec.Cmd
	warm                bool
	lastUsedAt          string
	idleTimer           *time.Timer
	startingCh          chan struct{}
	startErr            error
	activeInferencePath string
}

func NewLocalWhisperSttAdapter(cfg *types.SttConfig) *LocalWhisperSttAdapter {
	return &LocalWhisperSttAdapter{
		cfg:                 cfg,
		startupTimeout:      90 * time.Second,
		requestTimeout:      120 * time.Second,
		shutdownGrace:       2 * time.Second,
		activeInferencePath: "/inference",
	}
}

func (l *LocalWhisperSttAdapter) Name() types.SttBackendName { return types.SttLocalWhisper }

func (l *LocalWhisperSttAdapter) port() int {
	if l.cfg.LocalPort > 0 {
		return l.cfg.LocalPort
	}
	return 47824
}

func (l *LocalWhisperSttAdapter) buildServerArgs() []string {
	args := []string{"--host", "127.0.0.1", "--port", strconv.Itoa(l.port())}
	if m := strings.TrimSpace(l.cfg.LocalModel); m != "" {
		args = append([]string{"-m", m}, args...)
	}
	return args
}

func (l *LocalWhisperSttAdapter) resolveLaunchSpec() *localSpec {
	if bin := strings.TrimSpace(l.cfg.LocalBin); bin != "" {
		resolved := tts.ResolveExecutable(bin)
		if resolved == "" {
			return nil
		}
		lower := strings.ToLower(filepath.Base(resolved))
		if strings.Contains(lower, "server") {
			return &localSpec{mode: "server", kind: "whisper-server", command: resolved, args: l.buildServerArgs()}
		}
		if strings.Contains(lower, "mlx") {
			return &localSpec{mode: "cli", kind: "mlx_whisper", command: resolved}
		}
		return &localSpec{mode: "cli", kind: "whisper-cli", command: resolved}
	}
	if bin := tts.ResolveExecutable("whisper-server"); bin != "" {
		return &localSpec{mode: "server", kind: "whisper-server", command: bin, args: l.buildServerArgs()}
	}
	if bin := tts.ResolveExecutable("whisper-cli"); bin != "" {
		return &localSpec{mode: "cli", kind: "whisper-cli", command: bin}
	}
	if bin := tts.ResolveExecutable("mlx_whisper"); bin != "" {
		return &localSpec{mode: "cli", kind: "mlx_whisper", command: bin}
	}
	return nil
}

func (l *LocalWhisperSttAdapter) IsAvailable(_ context.Context) bool {
	return l.resolveLaunchSpec() != nil
}

func (l *LocalWhisperSttAdapter) Status() types.SttWorkerStatus {
	l.mu.Lock()
	alive := l.cmd != nil && l.cmd.Process != nil && l.warm
	var pid int
	if alive {
		pid = l.cmd.Process.Pid
	}
	lastUsed := l.lastUsedAt
	idleMs := l.cfg.IdleTimeoutMs
	l.mu.Unlock()

	var rss int64
	if alive && pid > 0 {
		rss = tts.ReadProcessRSSBytes(pid)
	}
	return types.SttWorkerStatus{
		Backend:       types.SttLocalWhisper,
		Warm:          alive,
		PID:           pid,
		RSSBytes:      rss,
		LastUsedAt:    lastUsed,
		IdleTimeoutMs: idleMs,
	}
}

func (l *LocalWhisperSttAdapter) Transcribe(ctx context.Context, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	if len(audioBytes) == 0 {
		return types.TranscribeResult{}, fmt.Errorf("cannot transcribe empty audio buffer")
	}
	spec := l.resolveLaunchSpec()
	if spec == nil {
		return types.TranscribeResult{}, fmt.Errorf("local whisper STT is not installed (neither whisper-server, whisper-cli, nor mlx_whisper found)")
	}
	if spec.mode == "cli" {
		return l.transcribeViaCLI(ctx, spec, audioBytes, opts)
	}
	return l.transcribeViaServer(ctx, spec, audioBytes, opts)
}

func (l *LocalWhisperSttAdapter) transcribeViaCLI(ctx context.Context, spec *localSpec, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	mimeType := strings.TrimSpace(opts.MimeType)
	if mimeType == "" {
		mimeType = "audio/wav"
	}
	filename := filepath.Base(strings.TrimSpace(opts.Filename))
	if filename == "" || filename == "." {
		filename = defaultFilenameForMime(mimeType)
	}
	lang := strings.TrimSpace(opts.Language)
	if lang == "" {
		lang = strings.TrimSpace(l.cfg.Language)
	}
	model := strings.TrimSpace(l.cfg.LocalModel)
	prompt := strings.TrimSpace(opts.Prompt)

	tempDir, err := os.MkdirTemp("", "rex-voice-stt-*")
	if err != nil {
		return types.TranscribeResult{}, err
	}
	defer func() { _ = os.RemoveAll(tempDir) }()

	inputPath := filepath.Join(tempDir, filename)
	if err := os.WriteFile(inputPath, audioBytes, 0o644); err != nil {
		return types.TranscribeResult{}, err
	}

	var args []string
	if spec.kind == "mlx_whisper" {
		args = []string{inputPath, "--output-format", "txt", "--output-dir", tempDir}
		if model != "" {
			args = append(args, "--model", model)
		}
		if lang != "" {
			args = append(args, "--language", lang)
		}
	} else {
		args = []string{"-f", inputPath, "--no-timestamps"}
		if model != "" {
			args = append(args, "-m", model)
		}
		if lang != "" {
			args = append(args, "-l", lang)
		}
		if prompt != "" {
			args = append(args, "--prompt", prompt)
		}
	}

	cctx, cancel := context.WithTimeout(ctx, l.requestTimeout)
	defer cancel()
	out, err := exec.CommandContext(cctx, spec.command, args...).Output()
	if err != nil {
		return types.TranscribeResult{}, err
	}

	rawOut := string(out)
	if spec.kind == "mlx_whisper" {
		stem := strings.TrimSuffix(filename, filepath.Ext(filename))
		if b, err := os.ReadFile(filepath.Join(tempDir, stem+".txt")); err == nil {
			rawOut = string(b)
		}
	}

	text, outLang, durMs := parseTranscriptPayload(rawOut, "", lang)
	l.mu.Lock()
	l.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	l.mu.Unlock()

	return types.TranscribeResult{
		Text:       text,
		Language:   outLang,
		DurationMs: durMs,
		Backend:    types.SttLocalWhisper,
	}, nil
}

func (l *LocalWhisperSttAdapter) transcribeViaServer(ctx context.Context, spec *localSpec, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	if err := l.ensureServerRunning(ctx, spec); err != nil {
		return types.TranscribeResult{}, err
	}
	l.clearIdleTimer()
	defer l.scheduleIdleUnload()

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
		lang = strings.TrimSpace(l.cfg.Language)
	}

	l.mu.Lock()
	path := l.activeInferencePath
	l.mu.Unlock()

	resp, err := l.postAudio(ctx, path, audioBytes, mimeType, filename, lang, opts.Prompt)
	if err != nil {
		return types.TranscribeResult{}, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_ = resp.Body.Close()
		alt := "/v1/audio/transcriptions"
		if path == "/v1/audio/transcriptions" {
			alt = "/inference"
		}
		retry, err := l.postAudio(ctx, alt, audioBytes, mimeType, filename, lang, opts.Prompt)
		if err != nil {
			return types.TranscribeResult{}, err
		}
		if retry.StatusCode != http.StatusNotFound {
			l.mu.Lock()
			l.activeInferencePath = alt
			l.mu.Unlock()
			path = alt
		}
		resp = retry
	}
	defer resp.Body.Close()

	rawBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errTxt := strings.TrimSpace(string(rawBytes))
		if len(errTxt) > 300 {
			errTxt = errTxt[:300]
		}
		return types.TranscribeResult{}, fmt.Errorf("local-whisper %s failed (%d): %s", path, resp.StatusCode, errTxt)
	}

	text, outLang, durMs := parseTranscriptPayload(string(rawBytes), resp.Header.Get("Content-Type"), lang)
	l.mu.Lock()
	l.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	l.mu.Unlock()

	return types.TranscribeResult{
		Text:       text,
		Language:   outLang,
		DurationMs: durMs,
		Backend:    types.SttLocalWhisper,
	}, nil
}

func (l *LocalWhisperSttAdapter) postAudio(ctx context.Context, path string, audioBytes []byte, mimeType, filename, lang, prompt string) (*http.Response, error) {
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	if err := writeMultipartAudioField(w, filename, mimeType, audioBytes); err != nil {
		return nil, err
	}
	_ = w.WriteField("response_format", "json")
	if m := strings.TrimSpace(l.cfg.LocalModel); m != "" {
		_ = w.WriteField("model", m)
	}
	if lang != "" {
		_ = w.WriteField("language", lang)
	}
	if p := strings.TrimSpace(prompt); p != "" {
		_ = w.WriteField("prompt", p)
	}
	_ = w.Close()

	cctx, cancel := context.WithTimeout(ctx, l.requestTimeout)
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", l.port(), path), &body)
	if err != nil {
		cancel()
		return nil, err
	}
	req.Header.Set("Content-Type", w.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		return nil, err
	}
	resp.Body = &cancelBody{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

type cancelBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelBody) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

func (l *LocalWhisperSttAdapter) ensureServerRunning(ctx context.Context, spec *localSpec) error {
	l.mu.Lock()
	if l.cmd != nil && l.warm {
		l.mu.Unlock()
		return nil
	}
	if l.startingCh != nil {
		ch := l.startingCh
		l.mu.Unlock()
		select {
		case <-ch:
			l.mu.Lock()
			err := l.startErr
			l.mu.Unlock()
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ch := make(chan struct{})
	l.startingCh = ch
	l.startErr = nil
	l.mu.Unlock()

	err := l.startServer(ctx, spec)

	l.mu.Lock()
	l.startErr = err
	l.startingCh = nil
	close(ch)
	l.mu.Unlock()
	return err
}

func (l *LocalWhisperSttAdapter) startServer(ctx context.Context, spec *localSpec) error {
	cmd := exec.Command(spec.command, spec.args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return err
	}

	l.mu.Lock()
	l.cmd = cmd
	l.warm = false
	l.activeInferencePath = "/inference"
	l.mu.Unlock()

	exited := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		l.mu.Lock()
		if l.cmd == cmd {
			l.cmd = nil
			l.warm = false
			if l.idleTimer != nil {
				l.idleTimer.Stop()
				l.idleTimer = nil
			}
		}
		l.mu.Unlock()
		exited <- err
	}()

	deadline := time.Now().Add(l.startupTimeout)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", l.port())

	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			_ = l.Unload(context.Background())
			return ctx.Err()
		case waitErr := <-exited:
			return fmt.Errorf("local-whisper exited during startup: %v", waitErr)
		default:
		}
		if l.probeHealthy(ctx, baseURL) {
			l.mu.Lock()
			l.warm = true
			l.mu.Unlock()
			l.scheduleIdleUnload()
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}

	_ = l.Unload(context.Background())
	return fmt.Errorf("timed out waiting for local-whisper server health")
}

func (l *LocalWhisperSttAdapter) probeHealthy(ctx context.Context, baseURL string) bool {
	hctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(hctx, http.MethodGet, baseURL+"/health", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true
	}
	if resp.StatusCode == http.StatusNotFound {
		req2, _ := http.NewRequestWithContext(hctx, http.MethodGet, baseURL+"/", nil)
		resp2, err := http.DefaultClient.Do(req2)
		if err != nil {
			return false
		}
		_ = resp2.Body.Close()
		return resp2.StatusCode >= 200 && resp2.StatusCode < 300
	}
	return false
}

func (l *LocalWhisperSttAdapter) clearIdleTimer() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.idleTimer != nil {
		l.idleTimer.Stop()
		l.idleTimer = nil
	}
}

func (l *LocalWhisperSttAdapter) scheduleIdleUnload() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.idleTimer != nil {
		l.idleTimer.Stop()
		l.idleTimer = nil
	}
	if !l.warm || l.cmd == nil || l.cfg.IdleTimeoutMs <= 0 {
		return
	}
	d := time.Duration(l.cfg.IdleTimeoutMs) * time.Millisecond
	l.idleTimer = time.AfterFunc(d, func() {
		_ = l.Unload(context.Background())
	})
}

func (l *LocalWhisperSttAdapter) Unload(_ context.Context) error {
	l.mu.Lock()
	if l.idleTimer != nil {
		l.idleTimer.Stop()
		l.idleTimer = nil
	}
	cmd := l.cmd
	l.warm = false
	l.mu.Unlock()

	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	_ = syscall.Kill(-pid, syscall.SIGTERM)
	deadline := time.Now().Add(l.shutdownGrace)
	for time.Now().Before(deadline) {
		l.mu.Lock()
		gone := l.cmd != cmd
		l.mu.Unlock()
		if gone {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	return nil
}
