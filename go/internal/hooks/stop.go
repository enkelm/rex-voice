package hooks

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/daemon"
	"github.com/enkelm/rex-voice/internal/types"
)

type StopHookKind string

const (
	HookAgyStop    StopHookKind = "agy-stop"
	HookClaudeStop StopHookKind = "claude-stop"
	HookCodexStop  StopHookKind = "codex-stop"
	HookPiStop     StopHookKind = "pi-stop"
)

func IsValidStopHookKind(v string) bool {
	switch StopHookKind(v) {
	case HookAgyStop, HookClaudeStop, HookCodexStop, HookPiStop:
		return true
	default:
		return false
	}
}

// SubagentInfo describes how a turn was identified as originating from a
// delegated subagent or background worker, plus optional structured metadata.
type SubagentInfo struct {
	DetectedBy string `json:"detectedBy"`
	ParentID   string `json:"parentId,omitempty"`
	Role       string `json:"role,omitempty"`
	ReportText string `json:"reportText,omitempty"`
}

type ParsedHookTurn struct {
	Kind       StopHookKind
	Agent      string
	RawText    string
	TurnKey    string
	SessionID  string
	Cwd        string
	IsSubagent bool
	Subagent   *SubagentInfo
}

// EffectiveText returns the substantive subagent report when extracted by a
// harness adapter (e.g. Antigravity send_message), otherwise RawText.
func (t *ParsedHookTurn) EffectiveText() string {
	if t == nil {
		return ""
	}
	if t.Subagent != nil && strings.TrimSpace(t.Subagent.ReportText) != "" {
		return strings.TrimSpace(t.Subagent.ReportText)
	}
	return strings.TrimSpace(t.RawText)
}

// StopHookClient is the narrow daemon client seam required by RunStopHookWithOptions.
type StopHookClient interface {
	EnsureDaemon(ctx context.Context, timeout time.Duration) bool
	Speak(ctx context.Context, req types.SpeakRequest) (types.SpeakResponse, error)
	PlayCue(ctx context.Context, req types.CueRequest) (types.CueResponse, error)
}

type RunStopHookOptions struct {
	StdinText *string
	LookupEnv func(string) string
	Cwd       string
	Config    *types.RexVoiceConfig
	Client    StopHookClient
}

type RunStopHookResult struct {
	Spoken bool
	Cued   bool
	Reason string
	ClipID string
}

func ParseStopHookInput(kind StopHookKind, stdinText string) *ParsedHookTurn {
	var payload map[string]any
	_ = json.Unmarshal([]byte(strings.TrimSpace(stdinText)), &payload)
	if payload == nil {
		payload = map[string]any{}
	}
	return adapterForKind(kind).Extract(payload, NewTranscriptReader())
}

func readStdinWithTimeout(timeout time.Duration) string {
	fi, err := os.Stdin.Stat()
	if err != nil || (fi.Mode()&os.ModeCharDevice) != 0 {
		return ""
	}
	ch := make(chan string, 1)
	go func() {
		b, _ := io.ReadAll(io.LimitReader(os.Stdin, 4<<20))
		ch <- string(b)
	}()
	select {
	case s := <-ch:
		return s
	case <-time.After(timeout):
		return ""
	}
}

func PrepareStopHookSpeakRequest(
	ctx context.Context,
	parsed *ParsedHookTurn,
	cfg types.RexVoiceConfig,
	cwd, sessionID, blockID string,
) (types.SpeakRequest, bool) {
	if parsed == nil {
		return types.SpeakRequest{}, false
	}
	sourceText := parsed.EffectiveText()
	if sourceText == "" {
		return types.SpeakRequest{}, false
	}
	effectiveCwd := strings.TrimSpace(parsed.Cwd)
	if effectiveCwd == "" {
		effectiveCwd = strings.TrimSpace(cwd)
	}
	projCfg := config.LoadProjectConfig(effectiveCwd)
	sumCfg := config.MergeSummarizeConfig(cfg.Summarize, projCfg)
	spoken := condense.CondenseForSpeech(ctx, sourceText, sumCfg, condense.Options{
		Mode:  projCfg.Condense,
		Style: projCfg.Style,
	})
	if strings.TrimSpace(spoken) == "" {
		return types.SpeakRequest{}, false
	}

	rawText := sourceText
	if projCfg.PersistRawText != nil && !*projCfg.PersistRawText {
		rawText = ""
	}

	return types.SpeakRequest{
		Text:      spoken,
		RawText:   rawText,
		Agent:     parsed.Agent,
		Source:    types.SourceHook,
		Condense:  types.CondenseNever,
		TurnKey:   parsed.TurnKey,
		SessionID: sessionID,
		BlockID:   blockID,
		Cwd:       effectiveCwd,
	}, true
}

func mergeSubagentPolicyOptions(proj config.ProjectConfig, global types.AudioConfig) SubagentPolicyOptions {
	mode := proj.SubagentMode
	if mode == "" {
		mode = global.SubagentMode
	}
	cue := proj.SubagentCue
	if cue == "" {
		cue = global.SubagentCue
	}
	return SubagentPolicyOptions{Mode: mode, Cue: cue}
}

func RunStopHookWithOptions(ctx context.Context, kind StopHookKind, opts RunStopHookOptions) RunStopHookResult {
	lookup := opts.LookupEnv
	if lookup == nil {
		lookup = os.Getenv
	}

	var cfg types.RexVoiceConfig
	if opts.Config != nil {
		cfg = *opts.Config
	} else {
		cfg = config.Load("")
	}

	fallbackCwd := strings.TrimSpace(opts.Cwd)
	if fallbackCwd == "" {
		fallbackCwd, _ = os.Getwd()
	}

	// Fast path for ephemeral worker panes when stdin isn't explicitly supplied and
	// neither env, global config, nor the current directory's project config opts in.
	if opts.StdinText == nil && audio.IsWorkerPaneEnv(lookup) {
		fallbackPolicy := mergeSubagentPolicyOptions(config.LoadProjectConfig(fallbackCwd), cfg.Audio)
		if ResolveSubagentPolicyWithConfig(lookup, fallbackPolicy) == SubagentSuppress {
			return RunStopHookResult{Spoken: false, Reason: "worker-pane"}
		}
	}

	var stdinText string
	if opts.StdinText != nil {
		stdinText = *opts.StdinText
	} else {
		stdinText = readStdinWithTimeout(2 * time.Second)
	}

	parsed := ParseStopHookInput(kind, stdinText)
	effectiveCwd := fallbackCwd
	if parsed != nil && strings.TrimSpace(parsed.Cwd) != "" {
		effectiveCwd = strings.TrimSpace(parsed.Cwd)
	}
	policyOpts := mergeSubagentPolicyOptions(config.LoadProjectConfig(effectiveCwd), cfg.Audio)
	decision := DecideStopHookActionWithOptions(parsed, lookup, policyOpts)
	if decision.Action == ActionSuppress {
		return RunStopHookResult{Spoken: false, Reason: decision.Reason}
	}

	sessionID := strings.TrimSpace(lookup("REX_SESSION"))
	blockID := strings.TrimSpace(lookup("REX_BLOCK"))

	client := opts.Client
	if client == nil {
		client = daemon.NewClient(cfg)
	}

	if decision.Action == ActionCue {
		if !client.EnsureDaemon(ctx, 3*time.Second) {
			return RunStopHookResult{Spoken: false, Reason: "daemon-unreachable"}
		}
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		res, err := client.PlayCue(cctx, types.CueRequest{
			Cue:     decision.Cue,
			BlockID: blockID,
			Cwd:     effectiveCwd,
		})
		if err != nil {
			return RunStopHookResult{Spoken: false, Reason: "error"}
		}
		return RunStopHookResult{Spoken: false, Cued: res.Played, Reason: decision.Reason}
	}

	req, ok := PrepareStopHookSpeakRequest(ctx, parsed, cfg, fallbackCwd, sessionID, blockID)
	if !ok {
		return RunStopHookResult{Spoken: false, Reason: "empty-condensed-text"}
	}
	if !client.EnsureDaemon(ctx, 3*time.Second) {
		return RunStopHookResult{Spoken: false, Reason: "daemon-unreachable"}
	}
	sctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	resp, err := client.Speak(sctx, req)
	if err != nil {
		return RunStopHookResult{Spoken: false, Reason: "error"}
	}
	if resp.Skipped {
		reason := resp.Reason
		if reason == "" {
			reason = "skipped"
		}
		return RunStopHookResult{Spoken: false, Reason: reason, ClipID: resp.Clip.ID}
	}
	return RunStopHookResult{Spoken: true, ClipID: resp.Clip.ID}
}

func RunStopHook(ctx context.Context, kind StopHookKind) {
	_ = RunStopHookWithOptions(ctx, kind, RunStopHookOptions{})
}
