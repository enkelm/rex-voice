package daemon

import (
	"context"
	"regexp"
	"strings"
	"unicode"

	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/types"
)

const (
	defaultMaxChunkChars = 450
	minChunkChars        = 40
	defaultSummaryMax    = 900
	maxSegmentPauseMs    = 5000
	codeOmittedMarker    = "___REX_VOICE_CODE_BLOCK_OMITTED___"
)

var (
	reHTMLComment   = regexp.MustCompile(`(?s)<!--[\s\S]*?-->`)
	reBacktickBlock = regexp.MustCompile("(?s)```([\\s\\S]*?)```")
	reTildeBlock    = regexp.MustCompile("(?s)~~~([\\s\\S]*?)~~~")
	reReadMDImg     = regexp.MustCompile(`!\[([^\]]*)\]\([^)]*\)`)
	reReadMDLink    = regexp.MustCompile(`\[([^\]]+)\]\([^)]*\)`)
	reReadURL       = regexp.MustCompile(`(?i)\b(?:https?|file)://[^\s<>)\]]+`)
	reReadHTMLTag   = regexp.MustCompile(`<[^>]+>`)
	reReadHR        = regexp.MustCompile(`^([-*_])(?:\s*[-*_]){2,}$`)
	reReadTableRow  = regexp.MustCompile(`^\|.*\|$`)
	reReadTableSep  = regexp.MustCompile(`^\|?[\s:]*-{3,}[\s:]*(?:\|[\s:]*-{3,}[\s:]*)+\|?$`)
	reReadQuote     = regexp.MustCompile(`^(?:>\s*)+`)
	reReadHeading   = regexp.MustCompile(`^#{1,6}\s+`)
	reReadHeadTrail = regexp.MustCompile(`\s+#+\s*$`)
	reReadList      = regexp.MustCompile(`^(?:[-*+]|\d+[.)])\s+`)
	reReadTask      = regexp.MustCompile(`^\[[ xX]\]\s+`)
	reReadCode      = regexp.MustCompile("`+([^`]+)`+")
	reReadBold      = regexp.MustCompile(`\*\*([^*]+)\*\*`)
	reReadBoldU     = regexp.MustCompile(`__([^_]+)__`)
	reReadStrike    = regexp.MustCompile(`~~([^~]+)~~`)
	reReadEmptyP    = regexp.MustCompile(`\(\s*\)`)
	reReadEmptyB    = regexp.MustCompile(`\[\s*\]`)
	reReadMultiSp   = regexp.MustCompile(`\s+`)
	reReadSpPunct   = regexp.MustCompile(`\s+([,.;:!?])`)
)

func cleanInlineMD(s string) string {
	out := reReadCode.ReplaceAllString(s, "$1")
	out = condense.CollapseAbsolutePaths(out)
	out = reReadBold.ReplaceAllString(out, "$1")
	out = reReadBoldU.ReplaceAllString(out, "$1")
	out = reReadStrike.ReplaceAllString(out, "$1")
	out = reReadEmptyP.ReplaceAllString(out, " ")
	out = reReadEmptyB.ReplaceAllString(out, " ")
	out = strings.TrimSpace(reReadMultiSp.ReplaceAllString(out, " "))
	out = reReadSpPunct.ReplaceAllString(out, "$1")
	return out
}

func replaceFenceBlocks(text string, re *regexp.Regexp) string {
	return re.ReplaceAllStringFunc(text, func(m string) string {
		sub := re.FindStringSubmatch(m)
		if len(sub) < 2 {
			return "\n\n"
		}
		body := sub[1]
		if idx := strings.IndexByte(body, '\n'); idx >= 0 {
			body = body[idx+1:]
		} else {
			body = ""
		}
		if strings.TrimSpace(body) != "" {
			return "\n\n" + codeOmittedMarker + "\n\n"
		}
		return "\n\n"
	})
}

func cleanMarkdownToParagraphs(raw string) []string {
	text := strings.ReplaceAll(raw, "\r\n", "\n")
	text = reHTMLComment.ReplaceAllString(text, "\n")
	text = replaceFenceBlocks(text, reBacktickBlock)
	text = replaceFenceBlocks(text, reTildeBlock)
	text = reReadMDImg.ReplaceAllString(text, "$1")
	text = reReadMDLink.ReplaceAllString(text, "$1")
	text = reReadURL.ReplaceAllString(text, "")
	text = reReadHTMLTag.ReplaceAllString(text, " ")
	text = condense.DecodeHTMLEntities(text)

	var paragraphs []string
	var buf []string
	flush := func() {
		if len(buf) == 0 {
			return
		}
		if cleaned := cleanInlineMD(strings.Join(buf, " ")); cleaned != "" {
			paragraphs = append(paragraphs, cleaned)
		}
		buf = nil
	}

	for _, rawLine := range strings.Split(text, "\n") {
		trimmed := strings.TrimSpace(rawLine)
		if trimmed == "" {
			flush()
			continue
		}
		if trimmed == codeOmittedMarker {
			flush()
			if len(paragraphs) == 0 || paragraphs[len(paragraphs)-1] != "Code block omitted." {
				paragraphs = append(paragraphs, "Code block omitted.")
			}
			continue
		}
		if reReadHR.MatchString(trimmed) {
			flush()
			continue
		}
		if reReadTableRow.MatchString(trimmed) || reReadTableSep.MatchString(trimmed) {
			continue
		}
		line := strings.TrimSpace(reReadQuote.ReplaceAllString(trimmed, ""))
		if line == "" {
			continue
		}
		if reReadHeading.MatchString(line) {
			flush()
			line = strings.TrimSpace(reReadHeadTrail.ReplaceAllString(reReadHeading.ReplaceAllString(line, ""), ""))
			line = cleanInlineMD(line)
			if line != "" {
				if !strings.ContainsRune(".!?:-", rune(line[len(line)-1])) {
					line += "."
				}
				paragraphs = append(paragraphs, line)
			}
			continue
		}
		if reReadList.MatchString(line) {
			line = strings.TrimSpace(reReadList.ReplaceAllString(line, ""))
			line = strings.TrimSpace(reReadTask.ReplaceAllString(line, ""))
			if line != "" && !strings.ContainsRune(".!?:;", rune(line[len(line)-1])) {
				line += "."
			}
			if line != "" {
				buf = append(buf, line)
			}
			continue
		}
		buf = append(buf, line)
	}
	flush()
	return paragraphs
}

func splitLongUnit(text string, maxChars int) []string {
	var pieces []string
	rem := strings.TrimSpace(text)
	for len([]rune(rem)) > maxChars {
		runes := []rune(rem)
		slice := string(runes[:maxChars])
		clause := max(strings.LastIndex(slice, "; "), strings.LastIndex(slice, ": "), strings.LastIndex(slice, ", "))
		splitAt := -1
		if clause >= int(float64(len(slice))*0.4) {
			splitAt = clause + 1
		} else if sp := strings.LastIndex(slice, " "); sp >= int(float64(len(slice))*0.25) {
			splitAt = sp
		}
		if splitAt <= 0 {
			splitAt = len(slice)
		}
		head := strings.TrimSpace(rem[:splitAt])
		if head != "" {
			pieces = append(pieces, head)
		}
		rem = strings.TrimSpace(rem[splitAt:])
	}
	if rem != "" {
		pieces = append(pieces, rem)
	}
	return pieces
}

func splitIntoSentences(p string) []string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return nil
	}
	runes := []rune(trimmed)
	var out []string
	start := 0
	for i := 0; i < len(runes); i++ {
		if runes[i] == '.' || runes[i] == '!' || runes[i] == '?' {
			j := i + 1
			for j < len(runes) && strings.ContainsRune(`"')\]”’`, runes[j]) {
				j++
			}
			if j < len(runes) && unicode.IsSpace(runes[j]) {
				part := strings.TrimSpace(string(runes[start:j]))
				if part != "" {
					out = append(out, part)
				}
				for j < len(runes) && unicode.IsSpace(runes[j]) {
					j++
				}
				start = j
				i = j - 1
			}
		}
	}
	if start < len(runes) {
		if part := strings.TrimSpace(string(runes[start:])); part != "" {
			out = append(out, part)
		}
	}
	return out
}

func splitParagraphsIntoChunks(paragraphs []string, maxChars int) []string {
	var chunks []string
	current := ""
	appendUnit := func(unit string) {
		if unit == "" {
			return
		}
		if current == "" {
			current = unit
			return
		}
		if len([]rune(current))+1+len([]rune(unit)) <= maxChars {
			current += " " + unit
			return
		}
		chunks = append(chunks, current)
		current = unit
	}
	for _, p := range paragraphs {
		t := strings.TrimSpace(p)
		if t == "" {
			continue
		}
		if len([]rune(t)) <= maxChars {
			appendUnit(t)
			continue
		}
		for _, sent := range splitIntoSentences(t) {
			if len([]rune(sent)) <= maxChars {
				appendUnit(sent)
			} else {
				for _, piece := range splitLongUnit(sent, maxChars) {
					appendUnit(piece)
				}
			}
		}
	}
	if current != "" {
		chunks = append(chunks, current)
	}
	return chunks
}

func PrepareReadAloudChunks(ctx context.Context, rawText, mode, title string, maxChunkChars int, cfg types.SummarizeConfig) []string {
	if strings.TrimSpace(rawText) == "" {
		return nil
	}
	if maxChunkChars <= 0 {
		maxChunkChars = defaultMaxChunkChars
	}
	if maxChunkChars < minChunkChars {
		maxChunkChars = minChunkChars
	}

	var paragraphs []string
	if mode == "summary" {
		sumCfg := cfg
		if sumCfg.MaxSpokenChars < defaultSummaryMax {
			sumCfg.MaxSpokenChars = defaultSummaryMax
		}
		sum := condense.CondenseForSpeech(ctx, rawText, sumCfg, condense.Options{
			Mode:  types.CondenseAlways,
			Style: types.StyleBrief,
		})
		if t := strings.TrimSpace(sum); t != "" {
			paragraphs = []string{t}
		}
	} else {
		paragraphs = cleanMarkdownToParagraphs(rawText)
	}
	if len(paragraphs) == 0 {
		return nil
	}

	if ct := cleanInlineMD(title); ct != "" {
		fmtTitle := ct
		if !strings.ContainsRune(".!?:-", rune(ct[len(ct)-1])) {
			fmtTitle += "."
		}
		normTitle := strings.TrimRight(strings.ToLower(strings.TrimSpace(ct)), ".!?: \t")
		normFirst := strings.TrimRight(strings.ToLower(strings.TrimSpace(paragraphs[0])), ".!?: \t")
		if normFirst != normTitle &&
			!strings.HasPrefix(normFirst, normTitle+".") &&
			!strings.HasPrefix(normFirst, normTitle+":") &&
			!strings.HasPrefix(normFirst, normTitle+" ") {
			paragraphs = append([]string{fmtTitle}, paragraphs...)
		}
	}

	return splitParagraphsIntoChunks(paragraphs, maxChunkChars)
}

func NormalizeSpeechSegments(segments []types.SpeechSegment) []types.SpeechSegment {
	out := make([]types.SpeechSegment, 0, len(segments))
	for _, s := range segments {
		txt := strings.TrimSpace(s.Text)
		if txt == "" {
			continue
		}
		seg := types.SpeechSegment{Text: txt}
		if v := strings.TrimSpace(s.Voice); v != "" {
			seg.Voice = v
		}
		if s.PauseMs != nil {
			p := *s.PauseMs
			if p < 0 {
				p = 0
			}
			if p > maxSegmentPauseMs {
				p = maxSegmentPauseMs
			}
			seg.PauseMs = &p
		}
		if types.IsValidCueName(string(s.Cue)) {
			seg.Cue = s.Cue
		}
		out = append(out, seg)
	}
	return out
}
