package daemon

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/types"
)

const (
	maxBriefingChars    = 900
	maxDigestInputChars = 4800
	maxClipExcerptChars = 280
	briefingSysPrompt   = "You are giving a brief spoken standup catchup of recent coding agent updates. Combine them into 2 to 5 natural spoken sentences grouped by project. Drop IDs, file paths, and repetition. Plain spoken text only."
)

type projectGroup struct {
	project string
	clips   []types.ClipRecord
}

func groupClipsByProject(clips []types.ClipRecord) []projectGroup {
	idxByKey := make(map[string]int)
	var groups []projectGroup
	for _, c := range clips {
		if strings.TrimSpace(c.Text) == "" {
			continue
		}
		proj := condense.ProjectNameFromCwd(c.Cwd)
		idx, exists := idxByKey[proj]
		if !exists {
			idx = len(groups)
			idxByKey[proj] = idx
			groups = append(groups, projectGroup{project: proj})
		}
		groups[idx].clips = append(groups[idx].clips, c)
	}
	return groups
}

func formatRelativeAge(createdAt string, now time.Time) string {
	ts, err := time.Parse(time.RFC3339Nano, createdAt)
	if err != nil {
		ts, err = time.Parse(time.RFC3339, createdAt)
		if err != nil {
			return ""
		}
	}
	diffSec := max(0, int(math.Round(now.Sub(ts).Seconds())))
	if diffSec < 60 {
		return "just now"
	}
	if diffSec < 3600 {
		return fmt.Sprintf("%dm ago", int(math.Round(float64(diffSec)/60)))
	}
	if diffSec < 86400 {
		return fmt.Sprintf("%dh ago", int(math.Round(float64(diffSec)/3600)))
	}
	return fmt.Sprintf("%dd ago", int(math.Round(float64(diffSec)/86400)))
}

func ensureSentencePunct(s string) string {
	t := strings.TrimSpace(s)
	if t == "" {
		return ""
	}
	last := t[len(t)-1]
	if last == '.' || last == '!' || last == '?' {
		return t
	}
	return t + "."
}

func buildBriefingDigestInput(groups []projectGroup, now time.Time) string {
	var sections []string
	totalChars := 0
	for _, g := range groups {
		projLabel := g.project
		if projLabel == "" {
			projLabel = "general"
		}
		header := "Project: " + projLabel
		lines := []string{header}
		for _, c := range g.clips {
			agent := strings.TrimSpace(c.Agent)
			if agent == "" {
				agent = "agent"
			}
			age := formatRelativeAge(c.CreatedAt, now)
			metaParts := []string{agent, string(c.Status)}
			if age != "" {
				metaParts = append(metaParts, age)
			}
			cleanText := strings.Join(strings.Fields(c.Text), " ")
			excerpt := condense.TrimToSentenceBoundary(cleanText, maxClipExcerptChars)
			if excerpt == "" {
				continue
			}
			lines = append(lines, fmt.Sprintf("- [%s]: %s", strings.Join(metaParts, ", "), excerpt))
		}
		if len(lines) == 1 {
			continue
		}
		section := strings.Join(lines, "\n")
		if totalChars+len(section)+2 > maxDigestInputChars {
			rem := maxDigestInputChars - totalChars
			if rem > len(header)+30 && rem < len(section) {
				sections = append(sections, section[:rem]+"\n[truncated]")
			}
			break
		}
		sections = append(sections, section)
		totalChars += len(section) + 2
	}
	return strings.Join(sections, "\n\n")
}

func BuildDeterministicBriefing(clips []types.ClipRecord, maxChars int) string {
	if maxChars <= 0 {
		maxChars = maxBriefingChars
	}
	groups := groupClipsByProject(clips)
	validCount := 0
	for _, g := range groups {
		validCount += len(g.clips)
	}
	if validCount == 0 {
		return ""
	}
	header := fmt.Sprintf("Catchup across %d updates.", validCount)
	if validCount == 1 {
		header = "Catchup with 1 update."
	}
	parts := []string{header}

	for _, g := range groups {
		var agentOrder []string
		byAgent := make(map[string][]string)
		for _, c := range g.clips {
			agent := strings.TrimSpace(c.Agent)
			if agent == "" {
				agent = "agent"
			}
			sent := ensureSentencePunct(strings.Join(strings.Fields(c.Text), " "))
			if sent == "" {
				continue
			}
			if _, ok := byAgent[agent]; !ok {
				agentOrder = append(agentOrder, agent)
			}
			byAgent[agent] = append(byAgent[agent], sent)
		}
		var entries []string
		for _, agent := range agentOrder {
			entries = append(entries, agent+": "+strings.Join(byAgent[agent], " "))
		}
		if len(entries) == 0 {
			continue
		}
		if g.project != "" {
			parts = append(parts, fmt.Sprintf("In %s, %s", g.project, strings.Join(entries, " ")))
		} else {
			parts = append(parts, strings.Join(entries, " "))
		}
	}
	return condense.TrimToSentenceBoundary(strings.Join(parts, " "), maxChars)
}

func GenerateBriefingText(ctx context.Context, clips []types.ClipRecord, cfg types.SummarizeConfig) string {
	if len(clips) == 0 {
		return ""
	}
	groups := groupClipsByProject(clips)
	if len(groups) == 0 {
		return ""
	}
	hasSummarizer := strings.TrimSpace(cfg.Command) != "" || (strings.TrimSpace(cfg.URL) != "" && strings.TrimSpace(cfg.Model) != "")
	if hasSummarizer {
		if digest := buildBriefingDigestInput(groups, time.Now()); digest != "" {
			if sum := condense.CallSummarizerLLM(ctx, cfg, briefingSysPrompt, "Recent agent updates:\n\n"+digest, condense.CallSummarizerOptions{MaxTokens: 320}); sum != "" {
				return condense.TrimToSentenceBoundary(sum, maxBriefingChars)
			}
		}
	}
	return BuildDeterministicBriefing(clips, maxBriefingChars)
}
