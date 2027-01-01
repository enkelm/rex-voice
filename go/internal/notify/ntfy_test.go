package notify

import (
	"strings"
	"testing"

	"github.com/enkelm/rex-voice/internal/types"
)

func TestFormatNtfyActionsAndTitle(t *testing.T) {
	body := `{"answer":"Ship","answeredBy":"ntfy"}`
	clear := true
	header := FormatNtfyActionsHeader([]types.NtfyAction{
		{
			Action:  "http",
			Label:   "Ship",
			URL:     "https://mac.ts.net/prompts/p1/respond",
			Method:  "POST",
			Headers: map[string]string{"Content-Type": "application/json"},
			Body:    &body,
			Clear:   &clear,
		},
	})
	if !strings.Contains(header, "http, Ship, https://mac.ts.net/prompts/p1/respond") || !strings.Contains(header, "method=POST") || !strings.Contains(header, "clear=true") {
		t.Fatalf("unexpected actions header: %q", header)
	}
	if title := FormatNtfyTitle(types.ClipRecord{Agent: "claude", Cwd: "/Users/me/rex-voice"}); title != "claude - rex-voice" {
		t.Fatalf("unexpected title: %q", title)
	}
}
