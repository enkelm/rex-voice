package hooks

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
)

// HarnessAdapter normalizes a harness-specific Stop hook payload and optional
// transcript into a shared ParsedHookTurn.
type HarnessAdapter interface {
	Kind() StopHookKind
	Agent() string
	Extract(payload map[string]any, reader *TranscriptReader) *ParsedHookTurn
}

var harnessAdapters = map[StopHookKind]HarnessAdapter{
	HookAgyStop:    agyAdapter{},
	HookClaudeStop: claudeAdapter{},
	HookCodexStop:  codexAdapter{},
	HookPiStop:     piAdapter{},
}

func adapterForKind(kind StopHookKind) HarnessAdapter {
	if adapter, ok := harnessAdapters[kind]; ok {
		return adapter
	}
	return piAdapter{}
}

func firstNonEmpty(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok {
			if t := strings.TrimSpace(v); t != "" {
				return t
			}
		}
	}
	return ""
}

func extractPayloadCwd(payload map[string]any) string {
	if direct := firstNonEmpty(payload, "cwd", "workingDirectory", "working_directory"); direct != "" {
		return direct
	}
	for _, key := range []string{"workspacePaths", "workspace_paths"} {
		if arr, ok := payload[key].([]any); ok {
			for _, item := range arr {
				if s, ok := item.(string); ok {
					if trimmed := strings.TrimSpace(s); trimmed != "" {
						return trimmed
					}
				}
			}
		}
	}
	return ""
}

func extractPayloadSubagent(payload map[string]any) *SubagentInfo {
	parentID := firstNonEmpty(
		payload,
		"parentConversationId",
		"parent_conversation_id",
		"parentSessionId",
		"parent_session_id",
		"parentThreadId",
		"parent_thread_id",
	)
	role := firstNonEmpty(
		payload,
		"subagentRole",
		"subagent_role",
		"subagentType",
		"subagent_type",
		"agentType",
		"agent_type",
	)
	agentID := firstNonEmpty(payload, "agentId", "agent_id")
	hookEvent := firstNonEmpty(payload, "hookEventName", "hook_event_name")
	isSubagentBool := false
	if b, ok := payload["isSubagent"].(bool); ok && b {
		isSubagentBool = true
	}
	if b, ok := payload["is_subagent"].(bool); ok && b {
		isSubagentBool = true
	}

	if !strings.EqualFold(hookEvent, "SubagentStop") && !isSubagentBool && parentID == "" && agentID == "" && role == "" {
		return nil
	}
	detectedBy := "payload"
	if strings.EqualFold(hookEvent, "SubagentStop") {
		detectedBy = "payload-subagent-stop"
	}
	return &SubagentInfo{
		DetectedBy: detectedBy,
		ParentID:   parentID,
		Role:       role,
	}
}

func mergeSubagentInfo(primary, secondary *SubagentInfo) *SubagentInfo {
	if primary == nil && secondary == nil {
		return nil
	}
	if primary == nil {
		cp := *secondary
		return &cp
	}
	out := *primary
	if secondary == nil {
		return &out
	}
	if out.DetectedBy == "" {
		out.DetectedBy = secondary.DetectedBy
	}
	if out.ParentID == "" {
		out.ParentID = secondary.ParentID
	}
	if out.Role == "" {
		out.Role = secondary.Role
	}
	if out.ReportText == "" {
		out.ReportText = secondary.ReportText
	}
	return &out
}

func buildTurnKey(kind StopHookKind, payload map[string]any, sessionID, textForHash string) string {
	explicit := firstNonEmpty(payload, "turnKey", "turn_key", "turnId", "turn_id", "messageId", "message_id")
	if explicit != "" {
		sid := sessionID
		if sid == "" {
			sid = "default"
		}
		return string(kind) + ":" + sid + ":" + explicit
	}
	sum := sha256.Sum256([]byte(string(kind) + "\x00" + sessionID + "\x00" + textForHash))
	return string(kind) + ":" + hex.EncodeToString(sum[:])[:16]
}

func finalizeTurn(
	kind StopHookKind,
	agent string,
	payload map[string]any,
	sessionID string,
	cwd string,
	rawText string,
	subagent *SubagentInfo,
) *ParsedHookTurn {
	trimmedRaw := strings.TrimSpace(rawText)
	if trimmedRaw == "" && subagent != nil {
		trimmedRaw = strings.TrimSpace(subagent.ReportText)
	}
	if trimmedRaw == "" {
		return nil
	}
	turn := &ParsedHookTurn{
		Kind:       kind,
		Agent:      agent,
		RawText:    trimmedRaw,
		SessionID:  sessionID,
		Cwd:        cwd,
		IsSubagent: subagent != nil,
		Subagent:   subagent,
	}
	turn.TurnKey = buildTurnKey(kind, payload, sessionID, turn.EffectiveText())
	return turn
}

// --- Antigravity adapter ---

var (
	reAgySender    = regexp.MustCompile(`sender=([^\s\]>]+)`)
	reAgyTruncated = regexp.MustCompile(`(?s)(?:\r?\n|\\r?\\n)?<truncated \d+ bytes>\s*$`)
)

type agyAdapter struct{}

func (agyAdapter) Kind() StopHookKind { return HookAgyStop }
func (agyAdapter) Agent() string      { return "agy" }

func decodeAgyToolArg(raw string) (decoded string, needsFull bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if loc := reAgyTruncated.FindStringIndex(trimmed); loc != nil {
		needsFull = true
		trimmed = strings.TrimSpace(trimmed[:loc[0]])
	}
	if strings.HasPrefix(trimmed, "\"") {
		needsFull = true
		var unquoted string
		if json.Unmarshal([]byte(trimmed), &unquoted) == nil {
			return strings.TrimSpace(unquoted), needsFull
		}
		// Truncated JSON-quoted string (missing closing quote): strip leading quote and unescape common escapes.
		body := strings.TrimPrefix(trimmed, "\"")
		body = strings.TrimSuffix(body, "\"")
		replacer := strings.NewReplacer(
			`\n`, "\n",
			`\r`, "\r",
			`\t`, "\t",
			`\"`, `"`,
			`\\`, `\`,
		)
		return strings.TrimSpace(replacer.Replace(body)), true
	}
	return trimmed, needsFull
}

func inspectAgySubagentDispatch(entries []any) *SubagentInfo {
	sawUserInput := false
	sawSubagentDispatch := false
	senderID := ""

	for _, entry := range entries {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		typ, _ := m["type"].(string)
		src, _ := m["source"].(string)
		role, _ := m["role"].(string)
		if typ == "USER_INPUT" || src == "USER_EXPLICIT" || role == "user" {
			sawUserInput = true
			break
		}
		if typ == "SYSTEM_MESSAGE" || src == "SYSTEM" {
			content := extractTextFromContent(firstVal(m, "content", "text", "message"))
			if strings.Contains(content, "[Message]") && strings.Contains(content, "sender=") {
				sawSubagentDispatch = true
				if senderID == "" {
					if match := reAgySender.FindStringSubmatch(content); len(match) == 2 {
						senderID = strings.TrimSpace(match[1])
					}
				}
			}
		}
	}
	if sawUserInput || !sawSubagentDispatch {
		return nil
	}
	return &SubagentInfo{
		DetectedBy: "agy-transcript",
		ParentID:   senderID,
	}
}

func extractAgySendMessageReport(entries []any) (reportText, recipient string, needsFull bool) {
	for i := len(entries) - 1; i >= 0; i-- {
		m, ok := entries[i].(map[string]any)
		if !ok {
			continue
		}
		typ, _ := m["type"].(string)
		src, _ := m["source"].(string)
		role, _ := m["role"].(string)
		// Stop at the start of the current turn so stale send_message calls from prior turns are ignored.
		if typ == "SYSTEM_MESSAGE" || src == "SYSTEM" || typ == "USER_INPUT" || src == "USER_EXPLICIT" || role == "user" {
			break
		}
		toolCalls, ok := m["tool_calls"].([]any)
		if !ok || len(toolCalls) == 0 {
			continue
		}
		for j := len(toolCalls) - 1; j >= 0; j-- {
			tc, ok := toolCalls[j].(map[string]any)
			if !ok {
				continue
			}
			name, _ := tc["name"].(string)
			if name != "send_message" {
				continue
			}
			args, ok := tc["args"].(map[string]any)
			if !ok {
				continue
			}
			rawMsg := firstNonEmpty(args, "Message", "message")
			if rawMsg == "" {
				continue
			}
			msg, truncated := decodeAgyToolArg(rawMsg)
			if msg == "" {
				continue
			}
			rawRecip := firstNonEmpty(args, "Recipient", "recipient")
			recip, _ := decodeAgyToolArg(rawRecip)
			return msg, recip, truncated
		}
	}
	return "", "", false
}

func (a agyAdapter) Extract(payload map[string]any, reader *TranscriptReader) *ParsedHookTurn {
	if fi, ok := payload["fullyIdle"].(bool); ok && !fi {
		return nil
	}
	sid := firstNonEmpty(payload, "conversationId", "conversation_id", "sessionId", "session_id")
	cwd := extractPayloadCwd(payload)
	tp := firstNonEmpty(payload, "transcriptPath", "transcript_path")
	raw := firstNonEmpty(payload, "lastAssistantMessage", "last_assistant_message", "assistantText", "response", "message")
	subagent := extractPayloadSubagent(payload)

	if tp != "" {
		entries := reader.Read(tp)
		if raw == "" {
			raw, _ = extractLastAssistant(entries)
		}
		if transcriptSub := inspectAgySubagentDispatch(entries); transcriptSub != nil {
			subagent = mergeSubagentInfo(subagent, transcriptSub)
		}
		if subagent != nil {
			reportText, recipient, needsFull := extractAgySendMessageReport(entries)
			if needsFull && filepath.Base(tp) == "transcript.jsonl" {
				fullPath := filepath.Join(filepath.Dir(tp), "transcript_full.jsonl")
				if fullEntries := reader.Read(fullPath); len(fullEntries) > 0 {
					if fullReport, fullRecip, _ := extractAgySendMessageReport(fullEntries); fullReport != "" {
						reportText = fullReport
						if fullRecip != "" {
							recipient = fullRecip
						}
					}
				}
			}
			if reportText != "" {
				subagent.ReportText = reportText
			}
			if subagent.ParentID == "" && recipient != "" {
				subagent.ParentID = recipient
			}
		}
	}

	return finalizeTurn(a.Kind(), a.Agent(), payload, sid, cwd, raw, subagent)
}

// --- Claude Code adapter ---

type claudeAdapter struct{}

func (claudeAdapter) Kind() StopHookKind { return HookClaudeStop }
func (claudeAdapter) Agent() string      { return "claude" }

func inspectClaudeTranscript(entries []any, lastEntry map[string]any) (subagent *SubagentInfo, cwd string) {
	sawSidechain := false
	sawMainChain := false

	for i := len(entries) - 1; i >= 0; i-- {
		m, ok := entries[i].(map[string]any)
		if !ok {
			continue
		}
		if cwd == "" {
			cwd = firstNonEmpty(m, "cwd")
		}
		if sc, ok := m["isSidechain"].(bool); ok {
			if sc {
				sawSidechain = true
			} else {
				sawMainChain = true
			}
		}
	}

	lastIsSidechain := false
	if lastEntry != nil {
		if sc, ok := lastEntry["isSidechain"].(bool); ok && sc {
			lastIsSidechain = true
		}
	}
	if lastIsSidechain || (sawSidechain && !sawMainChain) {
		role := ""
		if lastEntry != nil {
			role = firstNonEmpty(lastEntry, "agentType", "agent_type", "subagentType", "subagent_type")
		}
		subagent = &SubagentInfo{
			DetectedBy: "claude-sidechain",
			Role:       role,
		}
	}
	return subagent, cwd
}

func (a claudeAdapter) Extract(payload map[string]any, reader *TranscriptReader) *ParsedHookTurn {
	sid := firstNonEmpty(payload, "session_id", "sessionId")
	cwd := extractPayloadCwd(payload)
	tp := firstNonEmpty(payload, "agent_transcript_path", "agentTranscriptPath", "transcript_path", "transcriptPath")
	raw := firstNonEmpty(payload, "last_assistant_message", "lastAssistantMessage")
	subagent := extractPayloadSubagent(payload)

	if tp != "" {
		entries := reader.Read(tp)
		lastText, lastEntry := extractLastAssistant(entries)
		if raw == "" {
			raw = lastText
		}
		transcriptSub, transcriptCwd := inspectClaudeTranscript(entries, lastEntry)
		subagent = mergeSubagentInfo(subagent, transcriptSub)
		if cwd == "" {
			cwd = transcriptCwd
		}
	}

	return finalizeTurn(a.Kind(), a.Agent(), payload, sid, cwd, raw, subagent)
}

// --- Codex adapter ---

type codexAdapter struct{}

func (codexAdapter) Kind() StopHookKind { return HookCodexStop }
func (codexAdapter) Agent() string      { return "codex" }

func inspectCodexSessionMeta(entries []any) (subagent *SubagentInfo, cwd string) {
	for _, entry := range entries {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		if typ, _ := m["type"].(string); typ != "session_meta" {
			continue
		}
		pl, ok := m["payload"].(map[string]any)
		if !ok {
			continue
		}
		if cwd == "" {
			cwd = firstNonEmpty(pl, "cwd")
		}
		forkedFrom := firstNonEmpty(pl, "forked_from_id", "forkedFromId")

		switch src := pl["source"].(type) {
		case string:
			if strings.EqualFold(strings.TrimSpace(src), "subagent") {
				subagent = &SubagentInfo{
					DetectedBy: "codex-session-meta",
					ParentID:   forkedFrom,
				}
			}
		case map[string]any:
			rawSub, hasSub := src["subagent"]
			if !hasSub {
				continue
			}
			info := &SubagentInfo{
				DetectedBy: "codex-session-meta",
			}
			switch sv := rawSub.(type) {
			case string:
				info.Role = strings.TrimSpace(sv)
			case map[string]any:
				if ts, ok := sv["thread_spawn"].(map[string]any); ok {
					info.ParentID = firstNonEmpty(ts, "parent_thread_id", "parentThreadId")
					info.Role = firstNonEmpty(ts, "agent_role", "agentRole", "agent_nickname", "agentNickname")
				} else {
					info.ParentID = firstNonEmpty(sv, "parent_thread_id", "parentThreadId")
					info.Role = firstNonEmpty(sv, "agent_role", "agentRole", "agent_nickname", "agentNickname", "role")
				}
			}
			if info.ParentID == "" {
				info.ParentID = forkedFrom
			}
			subagent = info
		}
		if subagent != nil && cwd != "" {
			break
		}
	}
	return subagent, cwd
}

func (a codexAdapter) Extract(payload map[string]any, reader *TranscriptReader) *ParsedHookTurn {
	sid := firstNonEmpty(payload, "session_id", "thread_id", "thread-id", "sessionId", "threadId")
	cwd := extractPayloadCwd(payload)
	tp := firstNonEmpty(payload, "transcript_path", "rollout_path", "transcriptPath", "rolloutPath")
	raw := firstNonEmpty(payload, "last_assistant_message", "last-assistant-message", "lastAssistantMessage", "message")
	subagent := extractPayloadSubagent(payload)

	if tp != "" {
		entries := reader.Read(tp)
		if raw == "" {
			raw, _ = extractLastAssistant(entries)
		}
		transcriptSub, transcriptCwd := inspectCodexSessionMeta(entries)
		subagent = mergeSubagentInfo(subagent, transcriptSub)
		if cwd == "" {
			cwd = transcriptCwd
		}
	}

	return finalizeTurn(a.Kind(), a.Agent(), payload, sid, cwd, raw, subagent)
}

// --- Pi adapter ---

type piAdapter struct{}

func (piAdapter) Kind() StopHookKind { return HookPiStop }
func (piAdapter) Agent() string      { return "pi" }

func inspectPiSessionHeader(entries []any) (subagent *SubagentInfo, cwd string) {
	for _, entry := range entries {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		if typ, _ := m["type"].(string); typ != "session" {
			continue
		}
		if cwd == "" {
			cwd = firstNonEmpty(m, "cwd")
		}
		// Pi sets parentSession on interactive /fork sessions too, so only
		// treat explicit subagent flags in the session header as subagents.
		isSub := false
		if b, ok := m["isSubagent"].(bool); ok && b {
			isSub = true
		}
		if b, ok := m["is_subagent"].(bool); ok && b {
			isSub = true
		}
		if isSub {
			subagent = &SubagentInfo{
				DetectedBy: "pi-session-meta",
				ParentID:   firstNonEmpty(m, "parentSession", "parent_session"),
				Role:       firstNonEmpty(m, "subagentRole", "subagent_role"),
			}
		}
		break
	}
	return subagent, cwd
}

func (a piAdapter) Extract(payload map[string]any, reader *TranscriptReader) *ParsedHookTurn {
	sid := firstNonEmpty(payload, "session_id", "sessionId")
	cwd := extractPayloadCwd(payload)
	tp := firstNonEmpty(payload, "transcript_path", "transcriptPath")
	raw := firstNonEmpty(payload, "last_assistant_message", "lastAssistantMessage", "assistantText", "text", "message")
	subagent := extractPayloadSubagent(payload)

	if tp != "" {
		entries := reader.Read(tp)
		if raw == "" {
			raw, _ = extractLastAssistant(entries)
		}
		transcriptSub, transcriptCwd := inspectPiSessionHeader(entries)
		subagent = mergeSubagentInfo(subagent, transcriptSub)
		if cwd == "" {
			cwd = transcriptCwd
		}
	}

	return finalizeTurn(a.Kind(), a.Agent(), payload, sid, cwd, raw, subagent)
}
