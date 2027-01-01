package tts

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/types"
)

var reSayVoiceLine = regexp.MustCompile(`^(.+?)\s+[a-z]{2,3}[_-][A-Z0-9]{2,}\s+#`)

type SayTtsAdapter struct {
	cfg    *types.TtsConfig
	sayBin string

	mu              sync.Mutex
	lastUsedAt      string
	installedVoices map[string]bool
}

func NewSayTtsAdapter(cfg *types.TtsConfig) *SayTtsAdapter {
	return &SayTtsAdapter{
		cfg:    cfg,
		sayBin: "/usr/bin/say",
	}
}

func (s *SayTtsAdapter) Name() types.TtsBackendName { return types.TtsSay }

func (s *SayTtsAdapter) IsAvailable(_ context.Context) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	st, err := os.Stat(s.sayBin)
	return err == nil && !st.IsDir() && (st.Mode()&0o111) != 0
}

func (s *SayTtsAdapter) Synthesize(ctx context.Context, text string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return types.SynthesizeResult{}, fmt.Errorf("cannot synthesize empty text")
	}
	if err := os.MkdirAll(filepath.Dir(opts.OutputPath), 0o755); err != nil {
		return types.SynthesizeResult{}, err
	}

	voice := s.resolveMacVoice(ctx, opts.Voice)
	runSay := func(v string) error {
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		args := []string{}
		if v != "" {
			args = append(args, "-v", v)
		}
		if s.cfg.SayRate != nil {
			args = append(args, "-r", strconv.Itoa(*s.cfg.SayRate))
		}
		args = append(args, "-o", opts.OutputPath, "--data-format=LEI16@24000", cleaned)
		return exec.CommandContext(cctx, s.sayBin, args...).Run()
	}

	if err := runSay(voice); err != nil {
		if voice != "" && ctx.Err() == nil {
			if err2 := runSay(""); err2 != nil {
				return types.SynthesizeResult{}, err2
			}
		} else {
			return types.SynthesizeResult{}, err
		}
	}

	s.mu.Lock()
	s.lastUsedAt = time.Now().UTC().Format(time.RFC3339)
	s.mu.Unlock()

	return types.SynthesizeResult{
		AudioPath:  opts.OutputPath,
		DurationMs: audio.ProbeAudioDurationMs(opts.OutputPath),
		MimeType:   "audio/wav",
		Backend:    types.TtsSay,
	}, nil
}

func (s *SayTtsAdapter) resolveMacVoice(ctx context.Context, requested string) string {
	if pref := strings.TrimSpace(s.cfg.SayVoice); pref != "" {
		return pref
	}
	cand := strings.TrimSpace(requested)
	if cand == "" {
		return ""
	}
	voices := s.getInstalledVoices(ctx)
	if voices[strings.ToLower(cand)] {
		return cand
	}
	return ""
}

func (s *SayTtsAdapter) getInstalledVoices(ctx context.Context) map[string]bool {
	s.mu.Lock()
	if s.installedVoices != nil {
		v := s.installedVoices
		s.mu.Unlock()
		return v
	}
	s.mu.Unlock()

	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, s.sayBin, "-v", "?").Output()
	if err != nil {
		return nil
	}
	set := make(map[string]bool)
	for _, line := range strings.Split(string(out), "\n") {
		if m := reSayVoiceLine.FindStringSubmatch(line); len(m) == 2 {
			set[strings.ToLower(strings.TrimSpace(m[1]))] = true
		}
	}
	s.mu.Lock()
	s.installedVoices = set
	s.mu.Unlock()
	return set
}

func (s *SayTtsAdapter) Status() types.TtsWorkerStatus {
	s.mu.Lock()
	last := s.lastUsedAt
	s.mu.Unlock()
	return types.TtsWorkerStatus{
		Backend:    types.TtsSay,
		Warm:       false,
		RSSBytes:   0,
		LastUsedAt: last,
	}
}

func (s *SayTtsAdapter) Unload(_ context.Context) error { return nil }
