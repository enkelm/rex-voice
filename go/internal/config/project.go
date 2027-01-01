package config

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/enkelm/rex-voice/internal/types"
)

const ProjectConfigFileName = ".rex-voice.json"

// ProjectSummarizeConfig contains only the safe, non-executing summarizer fields
// allowed in a per-project .rex-voice.json override file.
type ProjectSummarizeConfig struct {
	Prompt         string `json:"prompt,omitempty"`
	MaxDirectChars int    `json:"maxDirectChars,omitempty"`
	MaxSpokenChars int    `json:"maxSpokenChars,omitempty"`
}

// ProjectConfig represents the strict allowlisted overrides loaded from .rex-voice.json.
type ProjectConfig struct {
	Mode           types.VoiceMode         `json:"mode,omitempty"`
	Voice          string                  `json:"voice,omitempty"`
	AgentVoices    map[string]string       `json:"agentVoices,omitempty"`
	Condense       types.CondenseMode      `json:"condense,omitempty"`
	Style          types.SpeakStyle        `json:"style,omitempty"`
	Cue            types.CueName           `json:"cue,omitempty"`
	SubagentMode   types.SubagentMode      `json:"subagentMode,omitempty"`
	SubagentCue    types.CueName           `json:"subagentCue,omitempty"`
	Summarize      *ProjectSummarizeConfig `json:"summarize,omitempty"`
	Pronunciations map[string]string       `json:"pronunciations,omitempty"`
	PersistRawText *bool                   `json:"persistRawText,omitempty"`
}

type cachedProjectEntry struct {
	mtimeNano int64
	size      int64
	config    ProjectConfig
}

type ProjectConfigStats struct {
	Hits   int
	Misses int
	Reads  int
}

type ProjectConfigLoader struct {
	mu      sync.RWMutex
	entries map[string]cachedProjectEntry
	homeDir string
	hits    int
	misses  int
	reads   int
}

func NewProjectConfigLoader(homeDir string) *ProjectConfigLoader {
	return &ProjectConfigLoader{
		entries: make(map[string]cachedProjectEntry),
		homeDir: strings.TrimSpace(homeDir),
	}
}

var defaultProjectLoader = NewProjectConfigLoader("")

func LoadProjectConfig(cwd string) ProjectConfig {
	return defaultProjectLoader.Load(cwd)
}

func ClearProjectConfigCache() {
	defaultProjectLoader.Clear()
}

func DiscoverProjectConfigPath(cwd string) string {
	home, _ := os.UserHomeDir()
	return discoverProjectConfigPath(cwd, home)
}

func discoverProjectConfigPath(cwd, homeDir string) string {
	trimmed := strings.TrimSpace(cwd)
	if trimmed == "" {
		return ""
	}
	dir := filepath.Clean(trimmed)
	if abs, err := filepath.Abs(dir); err == nil {
		dir = filepath.Clean(abs)
	}

	cleanHome := ""
	if h := strings.TrimSpace(homeDir); h != "" {
		cleanHome = filepath.Clean(h)
		if absH, err := filepath.Abs(cleanHome); err == nil {
			cleanHome = filepath.Clean(absH)
		}
	}

	for {
		candidate := filepath.Join(dir, ProjectConfigFileName)
		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			return candidate
		}

		// Stop after checking a directory containing .git (file or directory for worktrees).
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			return ""
		}

		// Never cross above $HOME when cwd starts inside $HOME.
		if cleanHome != "" && dir == cleanHome {
			return ""
		}

		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}

func (l *ProjectConfigLoader) Clear() {
	l.mu.Lock()
	l.entries = make(map[string]cachedProjectEntry)
	l.hits = 0
	l.misses = 0
	l.reads = 0
	l.mu.Unlock()
}

func (l *ProjectConfigLoader) Stats() ProjectConfigStats {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return ProjectConfigStats{
		Hits:   l.hits,
		Misses: l.misses,
		Reads:  l.reads,
	}
}

func (l *ProjectConfigLoader) Load(cwd string) ProjectConfig {
	home := l.homeDir
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	path := discoverProjectConfigPath(cwd, home)
	if path == "" {
		return ProjectConfig{}
	}

	st, err := os.Stat(path)
	if err != nil || st.IsDir() {
		return ProjectConfig{}
	}
	mtimeNano := st.ModTime().UnixNano()
	size := st.Size()

	l.mu.Lock()
	if entry, ok := l.entries[path]; ok && entry.mtimeNano == mtimeNano && entry.size == size {
		l.hits++
		cfg := cloneProjectConfig(entry.config)
		l.mu.Unlock()
		return cfg
	}
	l.mu.Unlock()

	raw, err := os.ReadFile(path)
	if err != nil {
		return ProjectConfig{}
	}
	parsed := ParseProjectConfig(raw)

	l.mu.Lock()
	if len(l.entries) >= 512 {
		l.entries = make(map[string]cachedProjectEntry)
	}
	l.entries[path] = cachedProjectEntry{
		mtimeNano: mtimeNano,
		size:      size,
		config:    parsed,
	}
	l.misses++
	l.reads++
	out := cloneProjectConfig(parsed)
	l.mu.Unlock()
	return out
}

func cloneProjectConfig(cfg ProjectConfig) ProjectConfig {
	out := cfg
	if cfg.AgentVoices != nil {
		m := make(map[string]string, len(cfg.AgentVoices))
		for k, v := range cfg.AgentVoices {
			m[k] = v
		}
		out.AgentVoices = m
	}
	if cfg.Pronunciations != nil {
		m := make(map[string]string, len(cfg.Pronunciations))
		for k, v := range cfg.Pronunciations {
			m[k] = v
		}
		out.Pronunciations = m
	}
	if cfg.Summarize != nil {
		cp := *cfg.Summarize
		out.Summarize = &cp
	}
	if cfg.PersistRawText != nil {
		v := *cfg.PersistRawText
		out.PersistRawText = &v
	}
	return out
}

func positiveInt(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 {
		return 0, false
	}
	n := int(math.Floor(f))
	if n <= 0 {
		return 0, false
	}
	return n, true
}

// ParseProjectConfig parses raw JSON bytes using a strict security allowlist.
// Malformed JSON fails open and returns an empty ProjectConfig.
func ParseProjectConfig(raw []byte) ProjectConfig {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return ProjectConfig{}
	}

	var cfg ProjectConfig

	if s, ok := obj["mode"].(string); ok {
		if trimmed := strings.TrimSpace(s); types.IsValidMode(trimmed) {
			cfg.Mode = types.VoiceMode(trimmed)
		}
	}

	if s, ok := obj["voice"].(string); ok {
		if trimmed := strings.TrimSpace(s); trimmed != "" {
			cfg.Voice = trimmed
		}
	}

	if av, ok := obj["agentVoices"].(map[string]any); ok {
		voices := make(map[string]string)
		for k, val := range av {
			vs, ok := val.(string)
			if !ok {
				continue
			}
			tk := strings.TrimSpace(k)
			tv := strings.TrimSpace(vs)
			if tk != "" && tv != "" {
				voices[tk] = tv
			}
		}
		if len(voices) > 0 {
			cfg.AgentVoices = voices
		}
	}

	if s, ok := obj["condense"].(string); ok {
		if trimmed := strings.TrimSpace(s); types.IsValidCondenseMode(trimmed) {
			cfg.Condense = types.CondenseMode(trimmed)
		}
	}

	if s, ok := obj["style"].(string); ok {
		if trimmed := strings.TrimSpace(s); types.IsValidSpeakStyle(trimmed) {
			cfg.Style = types.SpeakStyle(trimmed)
		}
	}

	if s, ok := obj["cue"].(string); ok {
		if trimmed := strings.TrimSpace(s); types.IsValidCueName(trimmed) {
			cfg.Cue = types.CueName(trimmed)
		}
	}

	if s, ok := obj["subagentMode"].(string); ok {
		if trimmed := strings.ToLower(strings.TrimSpace(s)); types.IsValidSubagentMode(trimmed) {
			cfg.SubagentMode = types.SubagentMode(trimmed)
		}
	}

	if s, ok := obj["subagentCue"].(string); ok {
		if trimmed := strings.ToLower(strings.TrimSpace(s)); types.IsValidCueName(trimmed) {
			cfg.SubagentCue = types.CueName(trimmed)
		}
	}

	// Strictly allowlist only prompt, maxDirectChars, and maxSpokenChars under summarize.
	if sumObj, ok := obj["summarize"].(map[string]any); ok {
		var sc ProjectSummarizeConfig
		hasAny := false
		if s, ok := sumObj["prompt"].(string); ok {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				sc.Prompt = trimmed
				hasAny = true
			}
		}
		if n, ok := positiveInt(sumObj["maxDirectChars"]); ok {
			sc.MaxDirectChars = n
			hasAny = true
		}
		if n, ok := positiveInt(sumObj["maxSpokenChars"]); ok {
			sc.MaxSpokenChars = n
			hasAny = true
		}
		if hasAny {
			cfg.Summarize = &sc
		}
	}

	if pronObj, ok := obj["pronunciations"].(map[string]any); ok {
		glossary := make(map[string]string)
		for k, val := range pronObj {
			vs, ok := val.(string)
			if !ok {
				continue
			}
			tk := strings.TrimSpace(k)
			tv := strings.TrimSpace(vs)
			if tk != "" && tv != "" {
				glossary[tk] = tv
			}
		}
		if len(glossary) > 0 {
			cfg.Pronunciations = glossary
		}
	}

	if b, ok := obj["persistRawText"].(bool); ok {
		v := b
		cfg.PersistRawText = &v
	}

	return cfg
}

// ResolveVoice enforces:
// explicit request voice > project agentVoices[agent] > project voice > global tts.agentVoices[agent] > global tts.defaultVoice.
func ResolveVoice(explicitVoice, agent string, proj ProjectConfig, globalTTS types.TtsConfig) string {
	if v := strings.TrimSpace(explicitVoice); v != "" {
		return v
	}
	if agent != "" && proj.AgentVoices != nil {
		if v := strings.TrimSpace(proj.AgentVoices[agent]); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(proj.Voice); v != "" {
		return v
	}
	if agent != "" && globalTTS.AgentVoices != nil {
		if v := strings.TrimSpace(globalTTS.AgentVoices[agent]); v != "" {
			return v
		}
	}
	return strings.TrimSpace(globalTTS.DefaultVoice)
}

// MergeSummarizeConfig overlays only the safe project summarize fields onto global SummarizeConfig.
func MergeSummarizeConfig(base types.SummarizeConfig, proj ProjectConfig) types.SummarizeConfig {
	out := base
	if proj.Summarize == nil {
		return out
	}
	if proj.Summarize.Prompt != "" {
		out.Prompt = proj.Summarize.Prompt
	}
	if proj.Summarize.MaxDirectChars > 0 {
		out.MaxDirectChars = proj.Summarize.MaxDirectChars
	}
	if proj.Summarize.MaxSpokenChars > 0 {
		out.MaxSpokenChars = proj.Summarize.MaxSpokenChars
	}
	return out
}

type pronunciationEntry struct {
	key         string
	replacement string
	anchoredRe  *regexp.Regexp
}

func isTokenWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

// ApplyPronunciations applies glossary replacements to spoken text before TTS synthesis.
// Keys are escaped, matched case-insensitively on word/token boundaries, and applied
// longest-key-first in a single pass so overlapping terms resolve deterministically.
func ApplyPronunciations(text string, glossary map[string]string) string {
	if text == "" || len(glossary) == 0 {
		return text
	}

	entries := make([]pronunciationEntry, 0, len(glossary))
	for rawKey, rawVal := range glossary {
		k := strings.TrimSpace(rawKey)
		v := strings.TrimSpace(rawVal)
		if k == "" || v == "" {
			continue
		}
		anchored, err := regexp.Compile("(?i)^" + regexp.QuoteMeta(k))
		if err != nil {
			continue
		}
		entries = append(entries, pronunciationEntry{
			key:         k,
			replacement: v,
			anchoredRe:  anchored,
		})
	}
	if len(entries) == 0 {
		return text
	}

	sort.Slice(entries, func(i, j int) bool {
		ri := utf8.RuneCountInString(entries[i].key)
		rj := utf8.RuneCountInString(entries[j].key)
		if ri != rj {
			return ri > rj
		}
		if len(entries[i].key) != len(entries[j].key) {
			return len(entries[i].key) > len(entries[j].key)
		}
		li := strings.ToLower(entries[i].key)
		lj := strings.ToLower(entries[j].key)
		if li != lj {
			return li < lj
		}
		return entries[i].key < entries[j].key
	})

	escaped := make([]string, len(entries))
	for i, e := range entries {
		escaped[i] = regexp.QuoteMeta(e.key)
	}
	combinedRe, err := regexp.Compile("(?i)(?:" + strings.Join(escaped, "|") + ")")
	if err != nil {
		return text
	}

	var b strings.Builder
	b.Grow(len(text))
	lastEmit := 0
	cursor := 0

	for cursor < len(text) {
		loc := combinedRe.FindStringIndex(text[cursor:])
		if loc == nil {
			break
		}
		pos := cursor + loc[0]

		// Verify left token boundary.
		if pos > 0 {
			prevRune, _ := utf8.DecodeLastRuneInString(text[:pos])
			if isTokenWordRune(prevRune) {
				_, size := utf8.DecodeRuneInString(text[pos:])
				if size <= 0 {
					size = 1
				}
				cursor = pos + size
				continue
			}
		}

		// Try entries longest-first at pos and accept the first with a valid right boundary.
		matched := false
		for _, entry := range entries {
			m := entry.anchoredRe.FindStringIndex(text[pos:])
			if m == nil || m[0] != 0 {
				continue
			}
			end := pos + m[1]
			if end < len(text) {
				nextRune, _ := utf8.DecodeRuneInString(text[end:])
				if isTokenWordRune(nextRune) {
					continue
				}
			}
			b.WriteString(text[lastEmit:pos])
			b.WriteString(entry.replacement)
			lastEmit = end
			cursor = end
			matched = true
			break
		}

		if !matched {
			_, size := utf8.DecodeRuneInString(text[pos:])
			if size <= 0 {
				size = 1
			}
			cursor = pos + size
		}
	}

	if lastEmit == 0 {
		return text
	}
	b.WriteString(text[lastEmit:])
	return b.String()
}
