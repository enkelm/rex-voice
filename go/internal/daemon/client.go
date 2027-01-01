package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

const (
	defaultSpawnTimeout = 5 * time.Second
	staleLockAge        = 15 * time.Second
)

type Client struct {
	BaseURL string
	DataDir string
	HTTP    *http.Client
}

func NewClient(cfg types.RexVoiceConfig) *Client {
	return &Client{
		BaseURL: fmt.Sprintf("http://%s:%d", cfg.Host, cfg.Port),
		DataDir: cfg.DataDir,
		HTTP:    &http.Client{},
	}
}

func (c *Client) requestJSON(ctx context.Context, method, path string, body any, timeout time.Duration, out any) error {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(cctx, method, c.BaseURL+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 10<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errObj struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errObj) == nil && errObj.Error != "" {
			return fmt.Errorf("%s", errObj.Error)
		}
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if out != nil && len(bytes.TrimSpace(raw)) > 0 {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func (c *Client) Health(ctx context.Context, timeout time.Duration) *types.DaemonHealth {
	if timeout <= 0 {
		timeout = 1500 * time.Millisecond
	}
	var h types.DaemonHealth
	if err := c.requestJSON(ctx, http.MethodGet, "/health", nil, timeout, &h); err != nil || !h.OK {
		return nil
	}
	return &h
}

func (c *Client) Presence(ctx context.Context) (types.PresenceSnapshot, error) {
	var snap types.PresenceSnapshot
	err := c.requestJSON(ctx, http.MethodGet, "/presence", nil, 2*time.Second, &snap)
	return snap, err
}

func (c *Client) EnsureDaemon(ctx context.Context, timeout time.Duration) bool {
	if c.Health(ctx, 800*time.Millisecond) != nil {
		return true
	}
	if timeout <= 0 {
		timeout = defaultSpawnTimeout
	}
	deadline := time.Now().Add(timeout)
	_ = os.MkdirAll(c.DataDir, 0o755)
	lockPath := filepath.Join(c.DataDir, "daemon-spawn.lock")

	tryAcquire := func() bool {
		f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			_ = f.Close()
			return true
		}
		if os.IsExist(err) {
			if st, statErr := os.Stat(lockPath); statErr == nil && time.Since(st.ModTime()) > staleLockAge {
				_ = os.Remove(lockPath)
				if f2, err2 := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644); err2 == nil {
					_ = f2.Close()
					return true
				}
			}
		}
		return false
	}

	acquired := tryAcquire()
	if acquired {
		defer func() { _ = os.Remove(lockPath) }()
		if c.Health(ctx, 500*time.Millisecond) != nil {
			return true
		}
		if exe, err := os.Executable(); err == nil {
			cmd := exec.Command(exe, "daemon", "run")
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			cmd.Stdin = nil
			cmd.Stdout = nil
			cmd.Stderr = nil
			_ = cmd.Start()
			if cmd.Process != nil {
				_ = cmd.Process.Release()
			}
		}
	}

	for time.Now().Before(deadline) {
		if c.Health(ctx, 500*time.Millisecond) != nil {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return c.Health(ctx, 500*time.Millisecond) != nil
}

func (c *Client) Speak(ctx context.Context, req types.SpeakRequest) (types.SpeakResponse, error) {
	var res types.SpeakResponse
	err := c.requestJSON(ctx, http.MethodPost, "/speak", req, 30*time.Second, &res)
	return res, err
}

func (c *Client) PlayCue(ctx context.Context, req types.CueRequest) (types.CueResponse, error) {
	var res types.CueResponse
	err := c.requestJSON(ctx, http.MethodPost, "/cue", req, 5*time.Second, &res)
	return res, err
}

func (c *Client) Briefing(ctx context.Context, req types.BriefingRequest) (types.BriefingResponse, error) {
	var res types.BriefingResponse
	err := c.requestJSON(ctx, http.MethodPost, "/briefing", req, 45*time.Second, &res)
	return res, err
}

func (c *Client) Read(ctx context.Context, req types.ReadRequest) (types.ReadResponse, error) {
	var res types.ReadResponse
	err := c.requestJSON(ctx, http.MethodPost, "/read", req, 60*time.Second, &res)
	return res, err
}

func (c *Client) Ask(ctx context.Context, req types.AskRequest) (types.AskResponse, error) {
	timeout := 30 * time.Second
	if req.Wait {
		t := 120 * time.Second
		if req.TimeoutMs > 0 {
			t = time.Duration(req.TimeoutMs) * time.Millisecond
		}
		if t+10*time.Second > timeout {
			timeout = t + 10*time.Second
		}
	}
	var res types.AskResponse
	err := c.requestJSON(ctx, http.MethodPost, "/ask", req, timeout, &res)
	return res, err
}

func (c *Client) ListPrompts(ctx context.Context, status types.PromptStatus, limit int) ([]types.PromptRecord, error) {
	q := url.Values{}
	if status != "" {
		q.Set("status", string(status))
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	path := "/prompts"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	var res struct {
		Prompts []types.PromptRecord `json:"prompts"`
	}
	err := c.requestJSON(ctx, http.MethodGet, path, nil, 5*time.Second, &res)
	return res.Prompts, err
}

func (c *Client) RespondPrompt(ctx context.Context, id, answer, answeredBy string) (map[string]any, error) {
	body := map[string]string{"answer": answer}
	if strings.TrimSpace(answeredBy) != "" {
		body["answeredBy"] = answeredBy
	}
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/prompts/"+url.PathEscape(id)+"/respond", body, 5*time.Second, &res)
	return res, err
}

func (c *Client) Transcribe(ctx context.Context, audioBase64 string, opts types.TranscribeOptions) (map[string]any, error) {
	payload := map[string]any{
		"audioBase64": audioBase64,
	}
	if opts.MimeType != "" {
		payload["mimeType"] = opts.MimeType
	}
	if opts.Filename != "" {
		payload["filename"] = opts.Filename
	}
	if opts.Language != "" {
		payload["language"] = opts.Language
	}
	if opts.Prompt != "" {
		payload["prompt"] = opts.Prompt
	}
	if opts.ReplyToClipID != "" {
		payload["replyToClipId"] = opts.ReplyToClipID
	}
	if opts.BlockID != "" {
		payload["blockId"] = opts.BlockID
	}
	if opts.SessionID != "" {
		payload["sessionId"] = opts.SessionID
	}
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/transcribe", payload, 60*time.Second, &res)
	return res, err
}

func (c *Client) ListClips(ctx context.Context, limit int, status types.ClipStatus, agent string) ([]types.ClipRecord, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if status != "" {
		q.Set("status", string(status))
	}
	if agent != "" {
		q.Set("agent", agent)
	}
	path := "/clips"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	var res struct {
		Clips []types.ClipRecord `json:"clips"`
	}
	err := c.requestJSON(ctx, http.MethodGet, path, nil, 5*time.Second, &res)
	return res.Clips, err
}

func (c *Client) Replay(ctx context.Context, clipID string) (map[string]any, error) {
	body := map[string]string{}
	if clipID != "" {
		body["clipId"] = clipID
	}
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/replay", body, 5*time.Second, &res)
	return res, err
}

func (c *Client) Stop(ctx context.Context) (map[string]any, error) {
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/stop", nil, 5*time.Second, &res)
	return res, err
}

func (c *Client) Skip(ctx context.Context) (map[string]any, error) {
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/skip", nil, 5*time.Second, &res)
	return res, err
}

func (c *Client) Mute(ctx context.Context) (map[string]any, error) {
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/mute", nil, 5*time.Second, &res)
	return res, err
}

func (c *Client) Unmute(ctx context.Context) (map[string]any, error) {
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/unmute", nil, 5*time.Second, &res)
	return res, err
}

func (c *Client) SetMode(ctx context.Context, mode types.VoiceMode, blockID string) (map[string]any, error) {
	body := map[string]any{"mode": mode}
	if blockID != "" {
		body["blockId"] = blockID
	}
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/mode", body, 5*time.Second, &res)
	return res, err
}

func (c *Client) Catchup(ctx context.Context) (map[string]any, error) {
	var res map[string]any
	err := c.requestJSON(ctx, http.MethodPost, "/playback/catchup", nil, 5*time.Second, &res)
	return res, err
}

func (c *Client) Shutdown(ctx context.Context) error {
	return c.requestJSON(ctx, http.MethodPost, "/shutdown", nil, 5*time.Second, nil)
}

func (c *Client) RestartDaemon(ctx context.Context, timeout time.Duration) bool {
	if timeout <= 0 {
		timeout = defaultSpawnTimeout
	}
	if before := c.Health(ctx, 800*time.Millisecond); before != nil {
		_ = c.Shutdown(ctx)
		stopDeadline := time.Now().Add(timeout)
		for time.Now().Before(stopDeadline) {
			cur := c.Health(ctx, 400*time.Millisecond)
			if cur == nil || cur.PID != before.PID {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if cur := c.Health(ctx, 400*time.Millisecond); cur != nil && cur.PID == before.PID {
			return false
		}
	}
	return c.EnsureDaemon(ctx, timeout)
}
