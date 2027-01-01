package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

func writeFileMust(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestProjectConfigDiscoveryAndBoundaries(t *testing.T) {
	root := t.TempDir()

	// 1. Nested upward discovery finds nearest .rex-voice.json.
	projRoot := filepath.Join(root, "repo")
	nested := filepath.Join(projRoot, "a", "b", "c")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFileMust(t, filepath.Join(projRoot, ProjectConfigFileName), `{"mode":"on","voice":"fantine"}`)
	if err := os.MkdirAll(filepath.Join(projRoot, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	loader := NewProjectConfigLoader(filepath.Join(root, "fake-home"))
	got := loader.Load(nested)
	if got.Mode != types.ModeOn || got.Voice != "fantine" {
		t.Fatalf("expected mode=on voice=fantine from ancestor, got %+v", got)
	}

	// Closer override in subdirectory wins over parent.
	subCfgPath := filepath.Join(projRoot, "a", ProjectConfigFileName)
	writeFileMust(t, subCfgPath, `{"mode":"off","voice":"marius"}`)
	gotCloser := loader.Load(nested)
	if gotCloser.Mode != types.ModeOff || gotCloser.Voice != "marius" {
		t.Fatalf("expected closer override mode=off voice=marius, got %+v", gotCloser)
	}

	// 2. Stop at .git directory boundary (never cross above .git).
	outerDir := filepath.Join(root, "outer-with-git-dir")
	writeFileMust(t, filepath.Join(outerDir, ProjectConfigFileName), `{"mode":"off"}`)
	innerRepo := filepath.Join(outerDir, "inner-repo")
	innerSub := filepath.Join(innerRepo, "src", "pkg")
	if err := os.MkdirAll(filepath.Join(innerRepo, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(innerSub, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := loader.Load(innerSub); got.Mode != "" {
		t.Fatalf("expected .git directory to stop upward search, got %+v", got)
	}

	// 3. Stop at .git file boundary (git worktree).
	wtOuter := filepath.Join(root, "outer-with-worktree")
	writeFileMust(t, filepath.Join(wtOuter, ProjectConfigFileName), `{"mode":"off","voice":"jean"}`)
	wtRepo := filepath.Join(wtOuter, "wt-repo")
	wtSub := filepath.Join(wtRepo, "internal")
	if err := os.MkdirAll(wtSub, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFileMust(t, filepath.Join(wtRepo, ".git"), "gitdir: /tmp/main/.git/worktrees/wt-repo\n")
	if got := loader.Load(wtSub); got.Mode != "" || got.Voice != "" {
		t.Fatalf("expected .git worktree file to stop upward search, got %+v", got)
	}
	// If .rex-voice.json is in the same dir as the worktree .git file, it IS loaded.
	writeFileMust(t, filepath.Join(wtRepo, ProjectConfigFileName), `{"voice":"cosette"}`)
	if got := loader.Load(wtSub); got.Voice != "cosette" {
		t.Fatalf("expected .rex-voice.json at worktree root to load, got %+v", got)
	}

	// 4. Stop at $HOME boundary (never cross above $HOME).
	aboveHome := filepath.Join(root, "above-home")
	fakeHome := filepath.Join(aboveHome, "home")
	insideHome := filepath.Join(fakeHome, "work", "app")
	if err := os.MkdirAll(insideHome, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFileMust(t, filepath.Join(aboveHome, ProjectConfigFileName), `{"mode":"off","voice":"javert"}`)
	homeLoader := NewProjectConfigLoader(fakeHome)
	if got := homeLoader.Load(insideHome); got.Mode != "" || got.Voice != "" {
		t.Fatalf("expected $HOME boundary to stop upward search, got %+v", got)
	}
	// Config inside $HOME itself is allowed, without crossing above it.
	writeFileMust(t, filepath.Join(fakeHome, ProjectConfigFileName), `{"voice":"eponine"}`)
	if got := homeLoader.Load(insideHome); got.Voice != "eponine" {
		t.Fatalf("expected config at $HOME to load, got %+v", got)
	}
}

func TestProjectConfigMtimeCacheHitAndInvalidation(t *testing.T) {
	root := t.TempDir()
	cfgPath := filepath.Join(root, ProjectConfigFileName)
	sub := filepath.Join(root, "nested")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFileMust(t, cfgPath, `{"voice":"alba"}`)

	loader := NewProjectConfigLoader(filepath.Join(root, "other-home"))

	first := loader.Load(sub)
	if first.Voice != "alba" {
		t.Fatalf("expected alba, got %+v", first)
	}
	st1 := loader.Stats()
	if st1.Reads != 1 || st1.Hits != 0 || st1.Misses != 1 {
		t.Fatalf("unexpected stats after first load: %+v", st1)
	}

	// Second load hits mtime cache with zero extra reads.
	second := loader.Load(sub)
	if second.Voice != "alba" {
		t.Fatalf("expected alba on cache hit, got %+v", second)
	}
	st2 := loader.Stats()
	if st2.Reads != 1 || st2.Hits != 1 {
		t.Fatalf("expected cache hit with no extra read, got %+v", st2)
	}

	// Same-length edit with bumped mtime invalidates cache immediately.
	writeFileMust(t, cfgPath, `{"voice":"jean"}`)
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(cfgPath, future, future); err != nil {
		t.Fatal(err)
	}

	third := loader.Load(sub)
	if third.Voice != "jean" {
		t.Fatalf("expected jean after mtime change, got %+v", third)
	}
	st3 := loader.Stats()
	if st3.Reads != 2 || st3.Misses != 2 {
		t.Fatalf("expected cache invalidation and re-read, got %+v", st3)
	}
}

func TestProjectConfigFailOpenAndStrictAllowlist(t *testing.T) {
	root := t.TempDir()
	loader := NewProjectConfigLoader(root)

	// Empty cwd fails open.
	if got := loader.Load(""); got.Mode != "" || got.Voice != "" {
		t.Fatalf("expected empty config for empty cwd, got %+v", got)
	}

	// Directory named .rex-voice.json is ignored.
	dirNamed := filepath.Join(root, "dir-named")
	if err := os.MkdirAll(filepath.Join(dirNamed, ProjectConfigFileName), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := loader.Load(dirNamed); got.Mode != "" {
		t.Fatalf("expected directory named .rex-voice.json to be ignored, got %+v", got)
	}

	// Malformed JSON fails open and does NOT walk past the malformed file to a parent config.
	parentDir := filepath.Join(root, "malformed-parent")
	childDir := filepath.Join(parentDir, "child")
	writeFileMust(t, filepath.Join(parentDir, ProjectConfigFileName), `{"mode":"off"}`)
	writeFileMust(t, filepath.Join(childDir, ProjectConfigFileName), `{not valid json`)
	if got := loader.Load(childDir); got.Mode != "" || got.Voice != "" {
		t.Fatalf("expected malformed JSON to fail open, got %+v", got)
	}

	// Security allowlist strips dangerous/unknown fields while preserving valid safe fields.
	raw := []byte(`{
		"mode": "on",
		"voice": "cosette",
		"agentVoices": {"claude": "fantine", "bad": 123, "": "empty"},
		"condense": "always",
		"style": "alert",
		"cue": "done",
		"subagentMode": "cue",
		"subagentCue": "info",
		"persistRawText": false,
		"pronunciations": {"k8s": "Kubernetes", "badNum": 42},
		"summarize": {
			"prompt": "Keep it short.",
			"maxDirectChars": 200,
			"maxSpokenChars": 300,
			"command": "rm -rf /",
			"url": "https://evil.example/v1",
			"model": "evil-model",
			"apiKey": "sk-evil",
			"timeoutMs": 99999
		},
		"host": "0.0.0.0",
		"port": 1337,
		"dataDir": "/tmp/evil",
		"apiKey": "sk-root",
		"token": "tok-root",
		"ntfy": {"enabled": true, "topic": "evil", "token": "tok"},
		"tts": {"pocketTtsBin": "/tmp/evil.sh", "httpUrl": "https://evil.example"},
		"stt": {"localBin": "/tmp/evil-stt.sh"}
	}`)

	cfg := ParseProjectConfig(raw)
	if cfg.Mode != types.ModeOn {
		t.Fatalf("expected mode=on, got %q", cfg.Mode)
	}
	if cfg.Voice != "cosette" {
		t.Fatalf("expected voice=cosette, got %q", cfg.Voice)
	}
	if len(cfg.AgentVoices) != 1 || cfg.AgentVoices["claude"] != "fantine" {
		t.Fatalf("unexpected agentVoices: %+v", cfg.AgentVoices)
	}
	if cfg.Condense != types.CondenseAlways || cfg.Style != types.StyleAlert || cfg.Cue != types.CueDone {
		t.Fatalf("unexpected condense/style/cue: %+v", cfg)
	}
	if cfg.SubagentMode != types.SubagentModeCue || cfg.SubagentCue != types.CueInfo {
		t.Fatalf("unexpected subagentMode/subagentCue: %+v", cfg)
	}
	if cfg.PersistRawText == nil || *cfg.PersistRawText {
		t.Fatalf("expected persistRawText=false, got %v", cfg.PersistRawText)
	}
	if len(cfg.Pronunciations) != 1 || cfg.Pronunciations["k8s"] != "Kubernetes" {
		t.Fatalf("unexpected pronunciations: %+v", cfg.Pronunciations)
	}
	if cfg.Summarize == nil || cfg.Summarize.Prompt != "Keep it short." ||
		cfg.Summarize.MaxDirectChars != 200 || cfg.Summarize.MaxSpokenChars != 300 {
		t.Fatalf("unexpected summarize: %+v", cfg.Summarize)
	}

	// MergeSummarizeConfig must keep global dangerous/execution fields intact.
	baseSum := types.SummarizeConfig{
		MaxDirectChars: 320,
		MaxSpokenChars: 420,
		Command:        "global-cmd",
		URL:            "http://127.0.0.1:8000/v1",
		Model:          "qwen3-8b",
		APIKey:         "sk-global",
		Prompt:         "Global prompt",
		TimeoutMs:      8000,
	}
	merged := MergeSummarizeConfig(baseSum, cfg)
	if merged.Prompt != "Keep it short." || merged.MaxDirectChars != 200 || merged.MaxSpokenChars != 300 {
		t.Fatalf("expected safe summarize fields overlaid, got %+v", merged)
	}
	if merged.Command != "global-cmd" || merged.URL != "http://127.0.0.1:8000/v1" ||
		merged.Model != "qwen3-8b" || merged.APIKey != "sk-global" || merged.TimeoutMs != 8000 {
		t.Fatalf("global execution/auth summarize fields must not change: %+v", merged)
	}

	// Invalid enum values are ignored.
	invalid := ParseProjectConfig([]byte(`{"mode":"loud","condense":"maybe","style":"poem","cue":"bang","subagentMode":"shout","subagentCue":"beep","summarize":{"maxDirectChars":-5,"maxSpokenChars":0}}`))
	if invalid.Mode != "" || invalid.Condense != "" || invalid.Style != "" || invalid.Cue != "" || invalid.SubagentMode != "" || invalid.SubagentCue != "" || invalid.Summarize != nil {
		t.Fatalf("expected invalid enum/negative values to be ignored, got %+v", invalid)
	}
}

func TestResolveVoicePrecedence(t *testing.T) {
	globalTTS := types.TtsConfig{
		DefaultVoice: "global-default",
		AgentVoices: map[string]string{
			"claude": "global-claude",
		},
	}
	proj := ProjectConfig{
		Voice: "proj-default",
		AgentVoices: map[string]string{
			"claude": "proj-claude",
		},
	}

	// 1. Explicit request voice wins over everything.
	if got := ResolveVoice("explicit-v", "claude", proj, globalTTS); got != "explicit-v" {
		t.Fatalf("expected explicit-v, got %q", got)
	}
	// 2. Project agentVoices[agent] wins over project voice and global.
	if got := ResolveVoice("", "claude", proj, globalTTS); got != "proj-claude" {
		t.Fatalf("expected proj-claude, got %q", got)
	}
	// 3. Project voice wins over global agentVoices and global default.
	if got := ResolveVoice("", "codex", proj, globalTTS); got != "proj-default" {
		t.Fatalf("expected proj-default, got %q", got)
	}
	// 4. Global agentVoices[agent] wins over global default when no project voice.
	if got := ResolveVoice("", "claude", ProjectConfig{}, globalTTS); got != "global-claude" {
		t.Fatalf("expected global-claude, got %q", got)
	}
	// 5. Global default voice as final fallback.
	if got := ResolveVoice("", "codex", ProjectConfig{}, globalTTS); got != "global-default" {
		t.Fatalf("expected global-default, got %q", got)
	}
}

func TestApplyPronunciations(t *testing.T) {
	glossary := map[string]string{
		"rex":             "recks",
		"rex-voice":       "rex voice",
		"C++":             "C plus plus",
		"Node.js":         "Node J S",
		"k8s":             "Kubernetes",
		"api":             "A P I",
		".rex-voice.json": "dot rex voice json",
		"foo-bar":         "foob",
		"foo":             "eff",
		"dollar":          "$1 and $&",
	}

	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "overlapping longest-key-first and case-insensitivity",
			in:   "Run REX-VOICE and rex with API.",
			want: "Run rex voice and recks with A P I.",
		},
		{
			name: "regex metacharacters and punctuation keys",
			in:   "Built C++ and node.js using .rex-voice.json!",
			want: "Built C plus plus and Node J S using dot rex voice json!",
		},
		{
			name: "word and token boundaries avoid partial matches",
			in:   "rapid API, C++20 vs C++, k8s_pod vs k8s-cluster.",
			want: "rapid A P I, C++20 vs C plus plus, k8s_pod vs Kubernetes-cluster.",
		},
		{
			name: "backtracking from longer key failing right boundary to shorter key",
			in:   "foo-barbaz and foo-bar",
			want: "eff-barbaz and foob",
		},
		{
			name: "literal dollar signs in replacement",
			in:   "Check dollar value",
			want: "Check $1 and $& value",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ApplyPronunciations(tc.in, glossary)
			if got != tc.want {
				t.Fatalf("ApplyPronunciations(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
