package hooks

import (
	"strings"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/types"
)

type SubagentPolicyMode = types.SubagentMode

const (
	SubagentSuppress SubagentPolicyMode = types.SubagentModeSuppress
	SubagentCue      SubagentPolicyMode = types.SubagentModeCue
	SubagentSpeak    SubagentPolicyMode = types.SubagentModeSpeak
)

func IsValidSubagentPolicyMode(v string) bool {
	return types.IsValidSubagentMode(strings.ToLower(strings.TrimSpace(v)))
}

type SubagentPolicyOptions struct {
	Mode types.SubagentMode
	Cue  types.CueName
}

type IngestAction string

const (
	ActionSpeak    IngestAction = "speak"
	ActionCue      IngestAction = "cue"
	ActionSuppress IngestAction = "suppress"
)

type TurnDecision struct {
	Action IngestAction
	Reason string
	Text   string
	Cue    types.CueName
}

func isTruthyEnv(value string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(value))
	return trimmed != "" && trimmed != "0" && trimmed != "false" && trimmed != "no"
}

// ResolveSubagentPolicy resolves how delegated subagent and worker-pane turns
// are handled across all harnesses using environment overrides alone.
func ResolveSubagentPolicy(lookup func(string) string) SubagentPolicyMode {
	return ResolveSubagentPolicyWithConfig(lookup, SubagentPolicyOptions{})
}

// ResolveSubagentPolicyWithConfig resolves subagent policy with precedence:
//  1. Explicit REX_VOICE_SUBAGENT_MODE=suppress|cue|speak
//  2. Legacy opt-in overrides REX_VOICE_ALLOW_SUBAGENT=1 or REX_VOICE_ALLOW_WORKER=1 -> speak
//  3. Configured mode (project .rex-voice.json > global config.json audio.subagentMode)
//  4. Default -> suppress
func ResolveSubagentPolicyWithConfig(lookup func(string) string, opts SubagentPolicyOptions) SubagentPolicyMode {
	if lookup != nil {
		if mode := strings.ToLower(strings.TrimSpace(lookup("REX_VOICE_SUBAGENT_MODE"))); types.IsValidSubagentMode(mode) {
			return SubagentPolicyMode(mode)
		}
		if isTruthyEnv(lookup("REX_VOICE_ALLOW_SUBAGENT")) || isTruthyEnv(lookup("REX_VOICE_ALLOW_WORKER")) {
			return SubagentSpeak
		}
	}
	if mode := strings.ToLower(strings.TrimSpace(string(opts.Mode))); types.IsValidSubagentMode(mode) {
		return SubagentPolicyMode(mode)
	}
	return SubagentSuppress
}

// ResolveSubagentCue resolves the earcon used when subagent policy is "cue":
//  1. Explicit REX_VOICE_SUBAGENT_CUE
//  2. Configured cue (project .rex-voice.json > global config.json audio.subagentCue)
//  3. Default -> done
func ResolveSubagentCue(lookup func(string) string, opts SubagentPolicyOptions) types.CueName {
	if lookup != nil {
		if cue := strings.ToLower(strings.TrimSpace(lookup("REX_VOICE_SUBAGENT_CUE"))); types.IsValidCueName(cue) {
			return types.CueName(cue)
		}
	}
	if cue := strings.ToLower(strings.TrimSpace(string(opts.Cue))); types.IsValidCueName(cue) {
		return types.CueName(cue)
	}
	return types.CueDone
}

// IsSubagentAllowedEnv reports whether subagent turns are configured to speak aloud.
func IsSubagentAllowedEnv(lookup func(string) string) bool {
	return ResolveSubagentPolicy(lookup) == SubagentSpeak
}

// DecideStopHookAction applies the shared subagent and worker-pane ingestion
// policy to a normalized harness turn using environment overrides alone.
func DecideStopHookAction(parsed *ParsedHookTurn, lookup func(string) string) TurnDecision {
	return DecideStopHookActionWithOptions(parsed, lookup, SubagentPolicyOptions{})
}

// DecideStopHookActionWithOptions applies the shared subagent and worker-pane
// ingestion policy with optional project/global config defaults.
func DecideStopHookActionWithOptions(parsed *ParsedHookTurn, lookup func(string) string, opts SubagentPolicyOptions) TurnDecision {
	policy := ResolveSubagentPolicyWithConfig(lookup, opts)
	isWorker := lookup != nil && audio.IsWorkerPaneEnv(lookup)

	if parsed == nil {
		if isWorker && policy == SubagentSuppress {
			return TurnDecision{Action: ActionSuppress, Reason: "worker-pane"}
		}
		return TurnDecision{Action: ActionSuppress, Reason: "no-assistant-text"}
	}

	isSubagentTurn := parsed.IsSubagent || parsed.Subagent != nil
	if !isSubagentTurn && !isWorker {
		text := parsed.EffectiveText()
		if text == "" {
			return TurnDecision{Action: ActionSuppress, Reason: "no-assistant-text"}
		}
		return TurnDecision{Action: ActionSpeak, Text: text}
	}

	reasonPrefix := "subagent"
	if !isSubagentTurn && isWorker {
		reasonPrefix = "worker-pane"
	}

	switch policy {
	case SubagentCue:
		return TurnDecision{
			Action: ActionCue,
			Reason: reasonPrefix + "-cue",
			Cue:    ResolveSubagentCue(lookup, opts),
		}
	case SubagentSpeak:
		text := parsed.EffectiveText()
		if text == "" {
			return TurnDecision{Action: ActionSuppress, Reason: "no-assistant-text"}
		}
		return TurnDecision{
			Action: ActionSpeak,
			Text:   text,
		}
	default:
		return TurnDecision{
			Action: ActionSuppress,
			Reason: reasonPrefix,
		}
	}
}
