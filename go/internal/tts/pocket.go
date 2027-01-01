package tts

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
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/types"
)

func ReadProcessRSSBytes(pid int) int64 {
	if pid <= 0 {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	if runtime.GOOS != "windows" {
		if out, err := exec.CommandContext(ctx, "ps", "-o", "rss=", "-g", strconv.Itoa(pid)).Output(); err == nil {
			var sumKB int64
			for _, f := range strings.Fields(string(out)) {
				if n, err := strconv.ParseInt(f, 10, 64); err == nil && n > 0 {
					sumKB += n
				}
			}
			if sumKB > 0 {
				return sumKB * 1024
			}
		}
	}
	if out, err := exec.CommandContext(ctx, "ps", "-o", "rss=", "-p", strconv.Itoa(pid)).Output(); err == nil {
		if kb, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64); err == nil && kb > 0 {
			return kb * 1024
		}
	}
	return 0
}

func ResolveExecutable(cmd string) string {
	if strings.Contains(cmd, "/") {
		if st, err := os.Stat(cmd); err == nil && !st.IsDir() && (st.Mode()&0o111) != 0 {
			return cmd
		}
		return ""
	}
	if p, err := exec.LookPath(cmd); err == nil {
		return p
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join("/opt/homebrew/bin", cmd),
		filepath.Join("/usr/local/bin", cmd),
		filepath.Join(home, ".local/bin", cmd),
		filepath.Join(home, ".cargo/bin", cmd),
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() && (st.Mode()&0o111) != 0 {
			return c
		}
	}
	return ""
}

type PocketTtsAdapter struct {
	cfg            *types.TtsConfig
	startupTimeout time.Duration
	requestTimeout time.Duration
	shutdownGrace  time.Duration

	mu         sync.Mutex
	cmd        *exec.Cmd
	warm       bool
	lastUsedAt string
	idleTimer  *time.Timer
	startingCh chan struct{}
	startErr   error
}

func NewPocketTtsAdapter(cfg *types.TtsConfig) *PocketTtsAdapter {
	return &PocketTtsAdapter{
		cfg:            cfg,
		startupTimeout: 90 * time.Second,
		requestTimeout: 60 * time.Second,
		shutdownGrace:  2 * time.Second,
	}
}

func (p *PocketTtsAdapter) Name() types.TtsBackendName { return types.TtsPocket }

func (p *PocketTtsAdapter) port() int {
	if p.cfg.PocketTtsPort > 0 {
		return p.cfg.PocketTtsPort
	}
	return 47822
}

func (p *PocketTtsAdapter) resolveLaunchSpec() (string, []string, bool) {
	portStr := strconv.Itoa(p.port())
	if bin := strings.TrimSpace(p.cfg.PocketTtsBin); bin != "" {
		if resolved := ResolveExecutable(bin); resolved != "" {
			return resolved, []string{"serve", "--host", "127.0.0.1", "--port", portStr}, true
		}
		return "", nil, false
	}
	if resolved := ResolveExecutable("pocket-tts"); resolved != "" {
		return resolved, []string{"serve", "--host", "127.0.0.1", "--port", portStr}, true
	}
	if uvx := ResolveExecutable("uvx"); uvx != "" {
		return uvx, []string{"--with", "tokenizers<1", "pocket-tts", "serve", "--host", "127.0.0.1", "--port", portStr}, true
	}
	return "", nil, false
}

func (p *PocketTtsAdapter) IsAvailable(_ context.Context) bool {
	_, _, ok := p.resolveLaunchSpec()
	return ok
}

func (p *PocketTtsAdapter) Status() types.TtsWorkerStatus {
	p.mu.Lock()
	alive := p.cmd != nil && p.cmd.Process != nil && p.warm
	var pid int
	if alive {
		pid = p.cmd.Process.Pid
	}
	lastUsed := p.lastUsedAt
	idleMs := p.cfg.IdleTimeoutMs
	p.mu.Unlock()

	var rss int64
	if alive && pid > 0 {
		rss = ReadProcessRSSBytes(pid)
	}
	return types.TtsWorkerStatus{
		Backend:       types.TtsPocket,
		Warm:          alive,
		PID:           pid,
		RSSBytes:      rss,
		LastUsedAt:    lastUsed,
		IdleTimeoutMs: idleMs,
	}
}

func (p *PocketTtsAdapter) Synthesize(ctx context.Context, text string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return types.SynthesizeResult{}, fmt.Errorf("cannot synthesize empty text")
	}
	if err := p.ensureRunning(ctx); err != nil {
		return types.SynthesizeResult{}, err
	}

	p.clearIdleTimer()
	defer p.scheduleIdleUnload()

	voice := strings.TrimSpace(opts.Voice)
	if voice == "" {
		voice = strings.TrimSpace(p.cfg.DefaultVoice)
	}

	resp, err := p.requestTTS(ctx, cleaned, voice)
	if err != nil {
		return types.SynthesizeResult{}, err
	}
	if resp.StatusCode == http.StatusBadRequest && voice != "" {
		_ = resp.Body.Close()
		resp, err = p.requestTTS(ctx, cleaned, "")
		if err != nil {
			return types.SynthesizeResult{}, err
		}
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 300))
		return types.SynthesizeResult{}, fmt.Errorf("pocket-tts /tts failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(errBody)))
	}

	rawWav, err := io.ReadAll(resp.Body)
	if err != nil {
		return types.SynthesizeResult{}, err
	}
	fixed := audio.FixWavHeader(rawWav)
	if err := os.MkdirAll(filepath.Dir(opts.OutputPath), 0o755); err != nil {
		return types.SynthesizeResult{}, err
	}
	if err := os.WriteFile(opts.OutputPath, fixed, 0o644); err != nil {
		return types.SynthesizeResult{}, err
	}

	p.mu.Lock()
	p.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	p.mu.Unlock()

	return types.SynthesizeResult{
		AudioPath:  opts.OutputPath,
		DurationMs: audio.ProbeAudioDurationMs(opts.OutputPath),
		MimeType:   "audio/wav",
		Backend:    types.TtsPocket,
	}, nil
}

func (p *PocketTtsAdapter) requestTTS(ctx context.Context, text, voice string) (*http.Response, error) {
	var body bytes.Buffer
	w := multipart.NewWriter(&body)
	_ = w.WriteField("text", text)
	if voice != "" {
		_ = w.WriteField("voice_url", voice)
	}
	_ = w.Close()

	cctx, cancel := context.WithTimeout(ctx, p.requestTimeout)
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/tts", p.port()), &body)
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
	resp.Body = &cancelReadCloser{ReadCloser: resp.Body, cancel: cancel}
	return resp, nil
}

type cancelReadCloser struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c *cancelReadCloser) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

func (p *PocketTtsAdapter) ensureRunning(ctx context.Context) error {
	p.mu.Lock()
	if p.cmd != nil && p.warm {
		p.mu.Unlock()
		return nil
	}
	if p.startingCh != nil {
		ch := p.startingCh
		p.mu.Unlock()
		select {
		case <-ch:
			p.mu.Lock()
			err := p.startErr
			p.mu.Unlock()
			return err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	ch := make(chan struct{})
	p.startingCh = ch
	p.startErr = nil
	p.mu.Unlock()

	err := p.startServer(ctx)

	p.mu.Lock()
	p.startErr = err
	p.startingCh = nil
	close(ch)
	p.mu.Unlock()
	return err
}

func (p *PocketTtsAdapter) startServer(ctx context.Context) error {
	bin, args, ok := p.resolveLaunchSpec()
	if !ok {
		return fmt.Errorf("pocket-tts is not installed (neither pocket-tts nor uvx found on PATH)")
	}

	cmd := exec.Command(bin, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var logBuf bytes.Buffer
	cmd.Stdout = &cappedBuffer{buf: &logBuf, limit: 4096}
	cmd.Stderr = &cappedBuffer{buf: &logBuf, limit: 4096}

	if err := cmd.Start(); err != nil {
		return err
	}

	p.mu.Lock()
	p.cmd = cmd
	p.warm = false
	p.mu.Unlock()

	exited := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		p.mu.Lock()
		if p.cmd == cmd {
			p.cmd = nil
			p.warm = false
			if p.idleTimer != nil {
				p.idleTimer.Stop()
				p.idleTimer = nil
			}
		}
		p.mu.Unlock()
		exited <- err
	}()

	deadline := time.Now().Add(p.startupTimeout)
	healthURL := fmt.Sprintf("http://127.0.0.1:%d/health", p.port())

	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			_ = p.Unload(context.Background())
			return ctx.Err()
		case waitErr := <-exited:
			return fmt.Errorf("pocket-tts server exited during startup (%v): %s", waitErr, strings.TrimSpace(logBuf.String()))
		default:
		}

		hctx, cancel := context.WithTimeout(ctx, time.Second)
		req, _ := http.NewRequestWithContext(hctx, http.MethodGet, healthURL, nil)
		resp, err := http.DefaultClient.Do(req)
		cancel()
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				p.mu.Lock()
				p.warm = true
				p.mu.Unlock()
				p.scheduleIdleUnload()
				return nil
			}
		}
		time.Sleep(200 * time.Millisecond)
	}

	_ = p.Unload(context.Background())
	return fmt.Errorf("timed out waiting for pocket-tts /health: %s", strings.TrimSpace(logBuf.String()))
}

func (p *PocketTtsAdapter) clearIdleTimer() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
}

func (p *PocketTtsAdapter) scheduleIdleUnload() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	if !p.warm || p.cmd == nil || p.cfg.IdleTimeoutMs <= 0 {
		return
	}
	d := time.Duration(p.cfg.IdleTimeoutMs) * time.Millisecond
	p.idleTimer = time.AfterFunc(d, func() {
		_ = p.Unload(context.Background())
	})
}

func (p *PocketTtsAdapter) Unload(_ context.Context) error {
	p.mu.Lock()
	if p.idleTimer != nil {
		p.idleTimer.Stop()
		p.idleTimer = nil
	}
	cmd := p.cmd
	p.warm = false
	p.mu.Unlock()

	if cmd == nil || cmd.Process == nil {
		return nil
	}
	pid := cmd.Process.Pid
	_ = syscall.Kill(-pid, syscall.SIGTERM)

	deadline := time.Now().Add(p.shutdownGrace)
	for time.Now().Before(deadline) {
		p.mu.Lock()
		gone := p.cmd != cmd
		p.mu.Unlock()
		if gone {
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
	return nil
}

type cappedBuffer struct {
	mu    sync.Mutex
	buf   *bytes.Buffer
	limit int
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.buf.Write(p)
	if c.buf.Len() > c.limit {
		b := c.buf.Bytes()
		keep := make([]byte, c.limit)
		copy(keep, b[len(b)-c.limit:])
		c.buf.Reset()
		c.buf.Write(keep)
	}
	return len(p), nil
}
