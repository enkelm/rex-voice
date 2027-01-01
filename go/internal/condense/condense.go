package condense

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/enkelm/rex-voice/internal/types"
)

const (
	DefaultMaxDirectChars    = 320
	DefaultMaxSpokenChars    = 420
	DefaultAlertMaxSpoken    = 180
	DefaultBriefMaxSpoken    = 600
	DefaultSummarizerTimeout = 8 * time.Second
	MaxLLMInputChars         = 6000
)

var DefaultVoiceMemoPrompt = strings.Join([]string{
	"Rewrite the coding assistant's message as a brief, natural spoken voice memo for text-to-speech.",
	"Guidelines:",
	"- 1 to 3 short, conversational sentences covering the main result and any question or decision needed from the user.",
	"- Speak like a human teammate leaving a quick voice note: drop all IDs, hashes, filenames, paths, ports, PIDs, flags, config keys, and code identifiers. Refer to things casually in plain English.",
	"- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
	"",
	"Example input:",
	"Updated `src/daemon/engine.ts` (`pid 84577`, `127.0.0.1:47821`) and ran test clip `my6idnt6-72a08fb9` with `forceSpeak: true` via [rex-voice-play](file:///Users/a/bin/rex-voice-play). Because `mode` is `auto`, Stop hooks archive as `unheard`. Want me to switch to `mode: on`?",
	"Example output:",
	"The audio test worked and played cleanly through your speakers. Automatic replies are still set to archive silently when you're away. Want me to switch it so replies play out loud locally?",
}, "\n")

var DefaultAlertPrompt = strings.Join([]string{
	"Rewrite the message as an ultra-short, urgency-first spoken alert for text-to-speech.",
	"Guidelines:",
	"- Exactly 1 short sentence, under 180 characters.",
	"- Lead with the critical status or action needed (e.g., \"Build failed on auth tests.\" or \"PR ready for review.\").",
	"- Drop all IDs, hashes, filenames, paths, ports, PIDs, flags, config keys, and code identifiers.",
	"- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
}, "\n")

var DefaultBriefPrompt = strings.Join([]string{
	"Rewrite the message as a crisp spoken status digest for text-to-speech.",
	"Guidelines:",
	"- 2 to 4 clear, natural spoken sentences summarizing the key findings, changes, or status from logs, diffs, or reports.",
	"- Drop raw IDs, hashes, full file paths, ports, PIDs, and formatting noise; refer to components in plain English.",
	"- Plain spoken text only: no markdown, no bullets, no quotes, no preamble.",
}, "\n")

var (
	reSpokenBlock   = regexp.MustCompile(`(?is)<spoken(?:\s[^>]*)?>([\s\S]*?)</spoken>`)
	reBacktickFence = regexp.MustCompile("(?s)```[^\\n]*\\n[\\s\\S]*?```|```[\\s\\S]*?```")
	reTildeFence    = regexp.MustCompile("(?s)~~~[^\\n]*\\n[\\s\\S]*?~~~|~~~[\\s\\S]*?~~~")
	reMDImage       = regexp.MustCompile(`!\[([^\]]*)\]\([^)]*\)`)
	reMDLink        = regexp.MustCompile(`\[([^\]]+)\]\([^)]*\)`)
	reRawURL        = regexp.MustCompile(`(?i)\b(?:https?|file)://[^\s<>)\]]+`)
	reHTMLTag       = regexp.MustCompile(`<[^>]+>`)
	reHorizRule     = regexp.MustCompile(`^([-*_])(?:\s*[-*_]){2,}$`)
	reTableRow      = regexp.MustCompile(`^\|.*\|$`)
	reTableSep      = regexp.MustCompile(`^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$`)
	reBlockquote    = regexp.MustCompile(`^(?:>\s*)+`)
	reHeading       = regexp.MustCompile(`^#{1,6}\s+`)
	reHeadingTrail  = regexp.MustCompile(`\s+#+\s*$`)
	reListItem      = regexp.MustCompile(`^(?:[-*+]|\d+[.)])\s+`)
	reTaskCheck     = regexp.MustCompile(`^\[[ xX]\]\s+`)
	reInlineCode    = regexp.MustCompile("`+([^`]+)`+")
	reBold          = regexp.MustCompile(`\*\*([^*]+)\*\*`)
	reBoldUnder     = regexp.MustCompile(`__([^_]+)__`)
	reStrike        = regexp.MustCompile(`~~([^~]+)~~`)
	reEmptyParens   = regexp.MustCompile(`\(\s*\)`)
	reEmptyBrackets = regexp.MustCompile(`\[\s*\]`)
	reMultiSpace    = regexp.MustCompile(`\s+`)
	reSpacePunct    = regexp.MustCompile(`\s+([,.;:!?])`)
	reThinkClosed   = regexp.MustCompile(`(?is)<think>[\s\S]*?</think>`)
	reThinkOpen     = regexp.MustCompile(`(?is)<think>[\s\S]*$`)
	reVoicePreamble = regexp.MustCompile(`(?i)^(?:here(?:'s| is) (?:the |a )?(?:short )?(?:spoken )?(?:voice memo|summary)[^:]*:\s*|(?:voice memo|summary):\s*)`)
	reWinPath       = regexp.MustCompile(`([A-Za-z]:\\(?:[^\\\s` + "`" + `'"()\[\]{},;<>]+\\)+)([^\\\s` + "`" + `'"()\[\]{},;<>:]+)(?::\d+(?::\d+)?)?`)
	rePosixPath     = regexp.MustCompile(`(^|[^A-Za-z0-9_])((?:~/|/(?:[^/\s` + "`" + `'"()\[\]{},;<>]+/)+))([^/\s` + "`" + `'"()\[\]{},;<>:]+)(?::\d+(?::\d+)?)?`)

	reTechPatterns = []*regexp.Regexp{
		regexp.MustCompile("`"),
		regexp.MustCompile(`\[[^\]]+\]\([^)]+\)`),
		regexp.MustCompile(`(?m)^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|.*\|)`),
		regexp.MustCompile(`\*\*[^*]+\*\*`),
		regexp.MustCompile(`(?i)\b(?:https?|file)://`),
		regexp.MustCompile(`(?:~/|/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)`),
		regexp.MustCompile(`(?i)\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|yaml|yml|toml|md|sh|py|swift|rs|go|lua|luau|cfg|conf|plist|wav|mp3|log|txt|env|sql|css|html)\b`),
		regexp.MustCompile(`(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`),
		regexp.MustCompile(`(?i)\b[a-z0-9]{6,}-[0-9a-f]{6,}\b`),
		regexp.MustCompile(`\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b`),
		regexp.MustCompile(`(?i)\bpid[\s:=#]+\d+\b`),
		regexp.MustCompile(`(?i)(?:^|\s)--[a-z0-9][a-z0-9-]*`),
		regexp.MustCompile(`(?i)\b[a-z][a-z0-9]*_[a-z0-9_]+\b`),
	}
	reHexWord = regexp.MustCompile(`(?i)\b[0-9a-f]{7,}\b`)
)

func ExtractSpokenBlock(raw string) (string, bool) {
	matches := reSpokenBlock.FindAllStringSubmatch(raw, -1)
	if len(matches) == 0 {
		return "", false
	}
	var parts []string
	for _, m := range matches {
		if len(m) > 1 {
			if p := strings.TrimSpace(m[1]); p != "" {
				parts = append(parts, p)
			}
		}
	}
	if len(parts) == 0 {
		return "", false
	}
	return strings.Join(parts, " "), true
}

func DecodeHTMLEntities(s string) string {
	r := strings.NewReplacer(
		"&nbsp;", " ", "&NBSP;", " ",
		"&amp;", "&", "&AMP;", "&",
		"&lt;", "<", "&LT;", "<",
		"&gt;", ">", "&GT;", ">",
		"&quot;", `"`, "&QUOT;", `"`,
		"&#39;", "'", "&apos;", "'", "&APOS;", "'",
	)
	return r.Replace(s)
}

func CollapseAbsolutePaths(text string) string {
	out := reWinPath.ReplaceAllString(text, "$2")
	out = rePosixPath.ReplaceAllString(out, "$1$3")
	return out
}

func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func stripSingleDelimEmphasis(text string, delim rune) string {
	runes := []rune(text)
	var b strings.Builder
	b.Grow(len(text))
	for i := 0; i < len(runes); i++ {
		if runes[i] == delim && (i == 0 || !isWordRune(runes[i-1])) {
			end := -1
			for j := i + 1; j < len(runes); j++ {
				if runes[j] == '\n' {
					break
				}
				if runes[j] == delim && (j+1 == len(runes) || !isWordRune(runes[j+1])) {
					end = j
					break
				}
			}
			if end > i+1 {
				for k := i + 1; k < end; k++ {
					b.WriteRune(runes[k])
				}
				i = end
				continue
			}
		}
		b.WriteRune(runes[i])
	}
	return b.String()
}

func TrimToSentenceBoundary(text string, maxChars int) string {
	cleaned := strings.TrimSpace(text)
	runes := []rune(cleaned)
	if len(runes) <= maxChars {
		return cleaned
	}
	if maxChars <= 3 {
		if maxChars <= 0 {
			return ""
		}
		return string(runes[:maxChars])
	}

	window := runes[:maxChars]
	bestEnd := -1
	for i := 0; i < len(window); i++ {
		ch := window[i]
		if ch == '.' || ch == '!' || ch == '?' {
			if i+1 == len(window) || unicode.IsSpace(window[i+1]) {
				bestEnd = i + 1
			}
		}
	}

	minAccept := int(float64(maxChars) * 0.35)
	if bestEnd >= minAccept {
		return strings.TrimSpace(string(window[:bestEnd]))
	}

	lastWin := window[len(window)-1]
	if (lastWin == '.' || lastWin == '!' || lastWin == '?') && (len(runes) == maxChars || unicode.IsSpace(runes[maxChars])) {
		return strings.TrimSpace(string(window))
	}

	slice := string(runes[:maxChars-1])
	lastBreak := max(
		strings.LastIndex(slice, " "),
		strings.LastIndex(slice, ","),
		strings.LastIndex(slice, ";"),
		strings.LastIndex(slice, ":"),
	)
	if lastBreak >= int(float64(len(slice))*0.4) {
		head := strings.TrimRight(slice[:lastBreak], ",;: \t\n\r")
		return head + "…"
	}
	return strings.TrimRightFunc(slice, unicode.IsSpace) + "…"
}

func hasMixedHexHash(s string) bool {
	for _, match := range reHexWord.FindAllString(s, -1) {
		hasDigit := false
		hasAlpha := false
		for _, r := range match {
			if r >= '0' && r <= '9' {
				hasDigit = true
			} else {
				hasAlpha = true
			}
		}
		if hasDigit && hasAlpha {
			return true
		}
	}
	return false
}

func isHeavilyCodeDense(raw string) bool {
	m1 := reBacktickFence.FindAllString(raw, -1)
	m2 := reTildeFence.FindAllString(raw, -1)
	total := len(m1) + len(m2)
	if total >= 2 {
		return true
	}
	if total == 0 {
		return false
	}
	codeChars := 0
	for _, s := range m1 {
		codeChars += len(s)
	}
	for _, s := range m2 {
		codeChars += len(s)
	}
	return len(raw) > 0 && float64(codeChars)/float64(len(raw)) >= 0.35
}

func NeedsVoiceRewrite(raw string, maxDirectChars int) bool {
	if maxDirectChars <= 0 {
		maxDirectChars = DefaultMaxDirectChars
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if len([]rune(trimmed)) > maxDirectChars {
		return true
	}
	if strings.Contains(trimmed, "\n") {
		return true
	}
	if isHeavilyCodeDense(trimmed) {
		return true
	}
	for _, pat := range reTechPatterns {
		if pat.MatchString(trimmed) {
			return true
		}
	}
	return hasMixedHexHash(trimmed)
}

func ResolveChatCompletionsURL(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	lower := strings.ToLower(trimmed)
	if strings.HasSuffix(lower, "/chat/completions") {
		return trimmed
	}
	if strings.HasSuffix(lower, "/v1") {
		return trimmed + "/chat/completions"
	}
	return trimmed + "/v1/chat/completions"
}

func unwrapQuotes(s string) string {
	if len(s) >= 2 && ((s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'')) {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

func CleanLLMVoiceOutput(raw string) string {
	out := reThinkClosed.ReplaceAllString(raw, " ")
	out = reThinkOpen.ReplaceAllString(out, " ")
	out = strings.TrimSpace(out)
	out = unwrapQuotes(out)
	out = reVoicePreamble.ReplaceAllString(out, "")
	out = unwrapQuotes(out)
	out = reInlineCode.ReplaceAllString(out, "$1")
	out = reBold.ReplaceAllString(out, "$1")
	out = reMultiSpace.ReplaceAllString(out, " ")
	return strings.TrimSpace(out)
}

func endsWithPunct(s string, chars string) bool {
	if s == "" {
		return false
	}
	last := s[len(s)-1]
	return strings.IndexByte(chars, last) >= 0
}

func CondenseForSpeechDeterministic(rawText string, maxSpokenChars int) string {
	if maxSpokenChars <= 0 {
		maxSpokenChars = DefaultMaxSpokenChars
	}
	if strings.TrimSpace(rawText) == "" {
		return ""
	}
	if spoken, ok := ExtractSpokenBlock(rawText); ok {
		return spoken
	}

	text := strings.ReplaceAll(rawText, "\r\n", "\n")
	hadCodeBlocks := reBacktickFence.MatchString(text) || reTildeFence.MatchString(text)

	text = reBacktickFence.ReplaceAllString(text, "\n")
	text = reTildeFence.ReplaceAllString(text, "\n")
	text = reMDImage.ReplaceAllString(text, "$1")
	text = reMDLink.ReplaceAllString(text, "$1")
	text = reRawURL.ReplaceAllString(text, "")
	text = reHTMLTag.ReplaceAllString(text, " ")
	text = DecodeHTMLEntities(text)

	var kept []string
	for _, rawLine := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			continue
		}
		if reHorizRule.MatchString(trimmed) || reTableRow.MatchString(trimmed) || reTableSep.MatchString(trimmed) {
			continue
		}
		line := reBlockquote.ReplaceAllString(trimmed, "")
		if reHeading.MatchString(line) {
			line = strings.TrimSpace(reHeadingTrail.ReplaceAllString(reHeading.ReplaceAllString(line, ""), ""))
			if line != "" && !endsWithPunct(line, ".!?:-") {
				line += "."
			}
		} else if reListItem.MatchString(line) {
			line = strings.TrimSpace(reListItem.ReplaceAllString(line, ""))
			line = strings.TrimSpace(reTaskCheck.ReplaceAllString(line, ""))
			if line != "" && !endsWithPunct(line, ".!?:;") {
				line += "."
			}
		}
		if line != "" {
			kept = append(kept, line)
		}
	}

	text = strings.Join(kept, " ")
	text = reInlineCode.ReplaceAllString(text, "$1")
	text = CollapseAbsolutePaths(text)
	text = reBold.ReplaceAllString(text, "$1")
	text = reBoldUnder.ReplaceAllString(text, "$1")
	text = reStrike.ReplaceAllString(text, "$1")
	text = stripSingleDelimEmphasis(text, '*')
	text = stripSingleDelimEmphasis(text, '_')
	text = reEmptyParens.ReplaceAllString(text, " ")
	text = reEmptyBrackets.ReplaceAllString(text, " ")
	text = strings.TrimSpace(reMultiSpace.ReplaceAllString(text, " "))
	text = reSpacePunct.ReplaceAllString(text, "$1")
	text = replaceDoubleDot(text)

	if text == "" && hadCodeBlocks {
		return "Done. Check the terminal for the code output."
	}
	return TrimToSentenceBoundary(text, maxSpokenChars)
}

func replaceDoubleDot(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if i+1 < len(s) && s[i] == '.' && s[i+1] == '.' {
			if i+2 < len(s) && s[i+2] == '.' {
				b.WriteString("...")
				i += 2
				continue
			}
			b.WriteByte('.')
			i++
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

type CallSummarizerOptions struct {
	MaxTokens int
	Timeout   time.Duration
}

func CallSummarizerLLM(ctx context.Context, cfg types.SummarizeConfig, systemPrompt, userContent string, opts CallSummarizerOptions) string {
	timeout := opts.Timeout
	if timeout <= 0 {
		if cfg.TimeoutMs > 0 {
			timeout = time.Duration(cfg.TimeoutMs) * time.Millisecond
		} else {
			timeout = DefaultSummarizerTimeout
		}
	}
	maxTokens := opts.MaxTokens
	if maxTokens <= 0 {
		maxTokens = 180
	}

	if cmdStr := strings.TrimSpace(cfg.Command); cmdStr != "" {
		cctx, cancel := context.WithTimeout(ctx, timeout)
		cmd := exec.CommandContext(cctx, "sh", "-c", cmdStr)
		cmd.Stdin = strings.NewReader(userContent)
		out, err := cmd.Output()
		cancel()
		if err == nil {
			if cleaned := CleanLLMVoiceOutput(string(out)); cleaned != "" {
				return cleaned
			}
		}
	}

	baseURL := strings.TrimSpace(cfg.URL)
	model := strings.TrimSpace(cfg.Model)
	if baseURL == "" || model == "" {
		return ""
	}

	bounded := userContent
	if len(bounded) > MaxLLMInputChars {
		bounded = bounded[:MaxLLMInputChars] + "\n[truncated]"
	}

	payload := map[string]any{
		"model":               model,
		"temperature":         0.2,
		"max_tokens":          maxTokens,
		"chat_template_kwargs": map[string]any{"enable_thinking": false},
		"messages": []map[string]string{
			{"role": "system", "content": systemPrompt},
			{"role": "user", "content": bounded},
		},
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return ""
	}

	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodPost, ResolveChatCompletionsURL(baseURL), bytes.NewReader(bodyBytes))
	if err != nil {
		return ""
	}
	req.Header.Set("Content-Type", "application/json")
	if key := strings.TrimSpace(cfg.APIKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return ""
	}

	var parsed struct {
		Choices []struct {
			Message struct {
				Content any `json:"content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed.Choices) == 0 {
		return ""
	}

	var content string
	switch v := parsed.Choices[0].Message.Content.(type) {
	case string:
		content = v
	case []any:
		var parts []string
		for _, item := range v {
			switch it := item.(type) {
			case string:
				parts = append(parts, it)
			case map[string]any:
				if t, ok := it["text"].(string); ok {
					parts = append(parts, t)
				}
			}
		}
		content = strings.Join(parts, " ")
	}
	if content == "" {
		content = parsed.Choices[0].Text
	}
	if content == "" {
		return ""
	}
	return CleanLLMVoiceOutput(content)
}

type Options struct {
	Mode  types.CondenseMode
	Style types.SpeakStyle
}

func CondenseForSpeech(ctx context.Context, rawText string, cfg types.SummarizeConfig, opts Options) string {
	if strings.TrimSpace(rawText) == "" {
		return ""
	}
	mode := opts.Mode
	if mode == "" {
		mode = types.CondenseAuto
	}
	style := opts.Style
	if style == "" {
		style = types.StyleMemo
	}

	if mode == types.CondenseNever {
		return strings.TrimSpace(rawText)
	}
	if spoken, ok := ExtractSpokenBlock(rawText); ok {
		return spoken
	}
	if style == types.StyleVerbatim {
		return strings.TrimSpace(rawText)
	}

	maxDirect := cfg.MaxDirectChars
	if maxDirect <= 0 {
		maxDirect = DefaultMaxDirectChars
	}
	maxSpoken := cfg.MaxSpokenChars
	switch style {
	case types.StyleAlert:
		if maxSpoken > 0 {
			maxSpoken = min(maxSpoken, DefaultAlertMaxSpoken)
		} else {
			maxSpoken = DefaultAlertMaxSpoken
		}
	case types.StyleBrief:
		if maxSpoken > 0 {
			maxSpoken = max(maxSpoken, DefaultBriefMaxSpoken)
		} else {
			maxSpoken = DefaultBriefMaxSpoken
		}
	default:
		if maxSpoken <= 0 {
			maxSpoken = DefaultMaxSpokenChars
		}
	}

	effectiveMaxDirect := maxDirect
	if style == types.StyleAlert {
		effectiveMaxDirect = min(maxDirect, maxSpoken)
	}

	shouldSummarize := mode == types.CondenseAlways || NeedsVoiceRewrite(rawText, effectiveMaxDirect)
	if shouldSummarize && (strings.TrimSpace(cfg.Command) != "" || (strings.TrimSpace(cfg.URL) != "" && strings.TrimSpace(cfg.Model) != "")) {
		sysPrompt := strings.TrimSpace(cfg.Prompt)
		if sysPrompt == "" {
			switch style {
			case types.StyleAlert:
				sysPrompt = DefaultAlertPrompt
			case types.StyleBrief:
				sysPrompt = DefaultBriefPrompt
			default:
				sysPrompt = DefaultVoiceMemoPrompt
			}
		}
		var userPrompt string
		var maxTok int
		switch style {
		case types.StyleAlert:
			userPrompt = "Rewrite this message as a single urgent spoken alert:\n\n" + rawText
			maxTok = 90
		case types.StyleBrief:
			userPrompt = "Rewrite this message as a concise spoken status digest:\n\n" + rawText
			maxTok = 280
		default:
			userPrompt = "Rewrite this assistant reply as a short spoken voice memo:\n\n" + rawText
			maxTok = 180
		}
		if summarized := CallSummarizerLLM(ctx, cfg, sysPrompt, userPrompt, CallSummarizerOptions{MaxTokens: maxTok}); summarized != "" {
			return TrimToSentenceBoundary(summarized, maxSpoken)
		}
	}

	return CondenseForSpeechDeterministic(rawText, maxSpoken)
}

func ProjectNameFromCwd(cwd string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(cwd), `/\`)
	if trimmed == "" {
		return ""
	}
	name := filepath.Base(strings.ReplaceAll(trimmed, `\`, "/"))
	if name == "." || name == "/" {
		return ""
	}
	return name
}
