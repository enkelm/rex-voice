package notify

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

var (
	reCRLF      = regexp.MustCompile(`[\r\n]+`)
	reHeaderBad = regexp.MustCompile(`[,;=\s]+`)
)

func sanitizeHeader(v string) string {
	return strings.TrimSpace(reCRLF.ReplaceAllString(v, " "))
}

func formatNtfyActionValue(raw string, trim bool) string {
	s := reCRLF.ReplaceAllString(raw, " ")
	if trim {
		s = strings.TrimSpace(s)
	}
	needsQuotes := len(s) == 0 || strings.ContainsAny(s, `,;"'`) || s != strings.TrimSpace(s)
	if !needsQuotes {
		return s
	}
	if strings.Contains(s, `"`) && !strings.Contains(s, `'`) {
		return "'" + s + "'"
	}
	escaped := strings.ReplaceAll(s, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	return `"` + escaped + `"`
}

func FormatNtfyActionsHeader(actions []types.NtfyAction) string {
	parts := make([]string, 0, len(actions))
	for _, a := range actions {
		tokens := []string{
			sanitizeHeader(a.Action),
			formatNtfyActionValue(a.Label, true),
			formatNtfyActionValue(a.URL, true),
		}
		if m := strings.TrimSpace(a.Method); m != "" {
			tokens = append(tokens, "method="+strings.ToUpper(sanitizeHeader(m)))
		}
		for k, v := range a.Headers {
			cleanKey := reHeaderBad.ReplaceAllString(sanitizeHeader(k), "")
			if cleanKey == "" {
				continue
			}
			tokens = append(tokens, "headers."+cleanKey+"="+formatNtfyActionValue(v, false))
		}
		if a.Body != nil {
			tokens = append(tokens, "body="+formatNtfyActionValue(*a.Body, false))
		}
		if a.Clear != nil {
			if *a.Clear {
				tokens = append(tokens, "clear=true")
			} else {
				tokens = append(tokens, "clear=false")
			}
		}
		parts = append(parts, strings.Join(tokens, ", "))
	}
	return strings.Join(parts, "; ")
}

func FormatNtfyTitle(clip types.ClipRecord) string {
	agent := strings.TrimSpace(clip.Agent)
	if agent == "" {
		agent = "rex-voice"
	}
	cwd := strings.TrimRight(strings.TrimSpace(clip.Cwd), `/\`)
	if cwd == "" {
		return sanitizeHeader(agent)
	}
	proj := filepath.Base(strings.ReplaceAll(cwd, `\`, "/"))
	if proj == "" || proj == "/" || proj == "." {
		return sanitizeHeader(agent)
	}
	return sanitizeHeader(agent + " - " + proj)
}

type NtfyNotifier struct {
	config  *types.NtfyConfig
	timeout time.Duration
}

func NewNtfyNotifier(cfg *types.NtfyConfig) *NtfyNotifier {
	return &NtfyNotifier{
		config:  cfg,
		timeout: 5 * time.Second,
	}
}

func (n *NtfyNotifier) Name() string { return "ntfy" }

func (n *NtfyNotifier) IsConfigured() bool {
	return n.config != nil &&
		n.config.Enabled &&
		strings.TrimSpace(n.config.ServerURL) != "" &&
		strings.TrimSpace(n.config.Topic) != ""
}

func (n *NtfyNotifier) Notify(ctx context.Context, clip types.ClipRecord, opts types.NotifyOptions) types.NotifyResult {
	if !n.IsConfigured() {
		return types.NotifyResult{Sent: false, Error: "ntfy notifier is not configured"}
	}

	serverURL := strings.TrimRight(strings.TrimSpace(n.config.ServerURL), "/")
	topic := strings.TrimLeft(strings.TrimSpace(n.config.Topic), "/")
	segs := strings.Split(topic, "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	endpoint := serverURL + "/" + strings.Join(segs, "/")

	title := strings.TrimSpace(opts.Title)
	if title != "" {
		title = sanitizeHeader(title)
	} else {
		title = FormatNtfyTitle(clip)
	}
	priority := opts.Priority
	if priority == "" {
		priority = n.config.Priority
	}
	if priority == "" {
		priority = "high"
	}
	tags := sanitizeHeader(opts.Tags)
	if tags == "" {
		tags = "loud_sound"
	}

	cctx, cancel := context.WithTimeout(ctx, n.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodPost, endpoint, strings.NewReader(clip.Text))
	if err != nil {
		return types.NotifyResult{Sent: false, Error: err.Error()}
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	req.Header.Set("Title", title)
	req.Header.Set("Priority", priority)
	req.Header.Set("Tags", tags)

	clickURL := strings.TrimSpace(opts.ClickURL)
	if clickURL == "" && strings.TrimSpace(n.config.ClipBaseURL) != "" && clip.ID != "" {
		clickURL = strings.TrimRight(strings.TrimSpace(n.config.ClipBaseURL), "/") + "/clips/" + url.PathEscape(clip.ID)
	}
	if clickURL != "" {
		req.Header.Set("Click", sanitizeHeader(clickURL))
	}
	if len(opts.Actions) > 0 {
		if formatted := FormatNtfyActionsHeader(opts.Actions); formatted != "" {
			req.Header.Set("Actions", formatted)
		}
	}

	token := strings.TrimSpace(n.config.Token)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		msg := err.Error()
		if token != "" {
			msg = strings.ReplaceAll(msg, token, "[REDACTED]")
		}
		return types.NotifyResult{Sent: false, Error: msg}
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return types.NotifyResult{Sent: true, StatusCode: resp.StatusCode}
	}
	return types.NotifyResult{
		Sent:       false,
		StatusCode: resp.StatusCode,
		Error:      fmt.Sprintf("ntfy returned HTTP %d", resp.StatusCode),
	}
}
