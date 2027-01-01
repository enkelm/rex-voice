package tts

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/enkelm/rex-voice/internal/types"
)

type Manager struct {
	cfg    *types.TtsConfig
	pocket types.TtsAdapter
	http   types.TtsAdapter
	say    types.TtsAdapter

	mu      sync.Mutex
	current types.TtsAdapter
}

func NewManager(cfg *types.TtsConfig) *Manager {
	m := &Manager{
		cfg:    cfg,
		pocket: NewPocketTtsAdapter(cfg),
		http:   NewHttpTtsAdapter(cfg),
		say:    NewSayTtsAdapter(cfg),
	}
	m.current = m.initialAdapter()
	return m
}

func (m *Manager) initialAdapter() types.TtsAdapter {
	switch m.cfg.Backend {
	case "say":
		return m.say
	case "http", "kokoro":
		return m.http
	default:
		return m.pocket
	}
}

func (m *Manager) candidateOrder() []types.TtsAdapter {
	switch m.cfg.Backend {
	case "say":
		return []types.TtsAdapter{m.say}
	case "http", "kokoro":
		return []types.TtsAdapter{m.http, m.say}
	default:
		return []types.TtsAdapter{m.pocket, m.http, m.say}
	}
}

func (m *Manager) Name() types.TtsBackendName {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.current.Name()
}

func (m *Manager) IsAvailable(ctx context.Context) bool {
	for _, a := range m.candidateOrder() {
		if a.IsAvailable(ctx) {
			return true
		}
	}
	return false
}

func (m *Manager) Synthesize(ctx context.Context, text string, opts types.SynthesizeOptions) (types.SynthesizeResult, error) {
	var errs []string
	for _, adapter := range m.candidateOrder() {
		if ctx.Err() != nil {
			return types.SynthesizeResult{}, ctx.Err()
		}
		if !adapter.IsAvailable(ctx) {
			continue
		}
		res, err := adapter.Synthesize(ctx, text, opts)
		if err == nil {
			m.mu.Lock()
			m.current = adapter
			m.mu.Unlock()
			return res, nil
		}
		if ctx.Err() != nil {
			return types.SynthesizeResult{}, err
		}
		errs = append(errs, fmt.Sprintf("%s: %v", adapter.Name(), err))
	}
	if len(errs) > 0 {
		return types.SynthesizeResult{}, fmt.Errorf("all TTS backends failed (%s)", strings.Join(errs, "; "))
	}
	return types.SynthesizeResult{}, fmt.Errorf("no available TTS backend found")
}

func (m *Manager) Status() types.TtsWorkerStatus {
	ps := m.pocket.Status()
	if ps.Warm {
		return ps
	}
	m.mu.Lock()
	cur := m.current
	m.mu.Unlock()
	return cur.Status()
}

func (m *Manager) Unload(ctx context.Context) error {
	_ = m.pocket.Unload(ctx)
	_ = m.http.Unload(ctx)
	_ = m.say.Unload(ctx)
	return nil
}
