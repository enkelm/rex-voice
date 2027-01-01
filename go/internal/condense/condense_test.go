package condense

import (
	"context"
	"strings"
	"testing"

	"github.com/enkelm/rex-voice/internal/types"
)

func TestCondenseDeterministicAndSpokenBlock(t *testing.T) {
	if got := CondenseForSpeechDeterministic("Intro\n<spoken>Short spoken reply.</spoken>\nMore", 200); got != "Short spoken reply." {
		t.Fatalf("unexpected spoken block: %q", got)
	}

	md := "## Build Summary\n- Updated `/Users/me/proj/src/app.ts` with **new_flag_name**.\n```ts\nconst x = 1;\n```\nSee [docs](https://example.com)."
	got := CondenseForSpeechDeterministic(md, 400)
	if strings.Contains(got, "```") || strings.Contains(got, "https://") || strings.Contains(got, "/Users/me") {
		t.Fatalf("markdown artifacts leaked: %q", got)
	}
	if !strings.Contains(got, "app.ts") || !strings.Contains(got, "new_flag_name") {
		t.Fatalf("expected basename and snake_case preserved: %q", got)
	}

	if !NeedsVoiceRewrite("Updated `engine.ts` for pid 1234", 320) {
		t.Fatalf("expected NeedsVoiceRewrite=true")
	}
	if NeedsVoiceRewrite("The build succeeded and all tests passed.", 320) {
		t.Fatalf("expected NeedsVoiceRewrite=false for clean prose")
	}

	if got := CondenseForSpeech(context.Background(), "Exact text", types.SummarizeConfig{}, Options{Mode: types.CondenseNever}); got != "Exact text" {
		t.Fatalf("expected verbatim in never mode: %q", got)
	}
}
