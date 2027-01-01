package hooks

import (
	"encoding/json"
	"os"
	"strings"
)

// TranscriptReader lazily reads and caches parsed JSONL/JSON transcript entries
// by file path so a single hook invocation never parses the same file twice.
type TranscriptReader struct {
	cache map[string][]any
}

func NewTranscriptReader() *TranscriptReader {
	return &TranscriptReader{
		cache: make(map[string][]any),
	}
}

func (r *TranscriptReader) Read(transcriptPath string) []any {
	trimmed := strings.TrimSpace(transcriptPath)
	if trimmed == "" {
		return nil
	}
	if r != nil {
		if entries, ok := r.cache[trimmed]; ok {
			return entries
		}
	}
	entries := ReadTranscriptEntries(trimmed)
	if r != nil {
		r.cache[trimmed] = entries
	}
	return entries
}

// ReadTranscriptEntries parses a JSONL or JSON transcript file into a slice of
// raw entries. Missing or malformed files fail open and return nil.
func ReadTranscriptEntries(transcriptPath string) []any {
	rawBytes, err := os.ReadFile(transcriptPath)
	if err != nil {
		return nil
	}
	raw := string(rawBytes)
	var entries []any
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		var entry any
		if json.Unmarshal([]byte(trimmed), &entry) == nil {
			entries = append(entries, entry)
		}
	}
	if len(entries) > 0 {
		return entries
	}

	var whole any
	if json.Unmarshal(rawBytes, &whole) != nil {
		return nil
	}
	switch v := whole.(type) {
	case []any:
		return v
	case map[string]any:
		for _, k := range []string{"messages", "entries", "steps"} {
			if list, ok := v[k].([]any); ok {
				return list
			}
		}
		return []any{v}
	}
	return nil
}

func isAssistantRole(v any) bool {
	s, _ := v.(string)
	return s == "assistant" || s == "model"
}

func extractTextFromContent(content any) string {
	if s, ok := content.(string); ok {
		return strings.TrimSpace(s)
	}
	arr, ok := content.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range arr {
		if s, ok := item.(string); ok {
			if t := strings.TrimSpace(s); t != "" {
				parts = append(parts, t)
			}
			continue
		}
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if th, ok := m["thought"].(bool); ok && th {
			continue
		}
		bt, _ := m["type"].(string)
		switch bt {
		case "thinking", "reasoning", "tool_use", "tool_call", "toolCall", "tool_result":
			continue
		}
		if txt, ok := m["text"].(string); ok && (bt == "" || bt == "text" || bt == "output_text") {
			if t := strings.TrimSpace(txt); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

func firstVal(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			return v
		}
	}
	return nil
}

func extractAssistantFromEntry(entry any) string {
	m, ok := entry.(map[string]any)
	if !ok {
		return ""
	}
	if m["type"] == "assistant.message" {
		if data, ok := m["data"].(map[string]any); ok {
			if t := extractTextFromContent(firstVal(data, "content", "text")); t != "" {
				return t
			}
		}
	}
	if msg, ok := m["message"].(map[string]any); ok {
		if isAssistantRole(msg["role"]) || m["type"] == "assistant" {
			if t := extractTextFromContent(firstVal(msg, "content", "parts", "text")); t != "" {
				return t
			}
		}
	}
	if pl, ok := m["payload"].(map[string]any); ok {
		if pl["type"] == "agent_message" {
			if s, ok := pl["message"].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		if isAssistantRole(pl["role"]) {
			if t := extractTextFromContent(firstVal(pl, "content", "parts", "text")); t != "" {
				return t
			}
		}
	}
	if item, ok := m["item"].(map[string]any); ok {
		if item["type"] == "agent_message" || isAssistantRole(item["role"]) {
			if t := extractTextFromContent(firstVal(item, "text", "content")); t != "" {
				return t
			}
		}
	}
	if pr, ok := m["plannerResponse"].(map[string]any); ok {
		if t := extractTextFromContent(firstVal(pr, "modifiedResponse", "response")); t != "" {
			return t
		}
	}
	if m["type"] == "PLANNER_RESPONSE" {
		return extractTextFromContent(firstVal(m, "content", "response"))
	}
	typ, _ := m["type"].(string)
	if isAssistantRole(m["role"]) || isAssistantRole(m["author"]) ||
		typ == "assistant" || typ == "model" || typ == "agent_message" || typ == "agent_response" {
		if t := extractTextFromContent(firstVal(m, "content", "parts", "text", "message", "response")); t != "" {
			return t
		}
	}
	return ""
}

func extractLastAssistant(entries []any) (string, map[string]any) {
	for i := len(entries) - 1; i >= 0; i-- {
		if txt := extractAssistantFromEntry(entries[i]); txt != "" {
			m, _ := entries[i].(map[string]any)
			return txt, m
		}
	}
	return "", nil
}

// ExtractAssistantFromTranscript returns the last assistant text found in a
// harness transcript file, or "" if unavailable.
func ExtractAssistantFromTranscript(transcriptPath string) string {
	entries := ReadTranscriptEntries(transcriptPath)
	txt, _ := extractLastAssistant(entries)
	return txt
}
