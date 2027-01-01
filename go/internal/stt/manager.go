package stt

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/enkelm/rex-voice/internal/types"
)

type Manager struct {
	cfg   *types.SttConfig
	local types.SttAdapter
	http  types.SttAdapter

	mu      sync.Mutex
	current types.SttAdapter
}

func NewManager(cfg *types.SttConfig) *Manager {
	m := &Manager{
		cfg:   cfg,
		local: NewLocalWhisperSttAdapter(cfg),
		http:  NewHttpSttAdapter(cfg),
	}
	m.current = m.initialAdapter()
	return m
}

func (m *Manager) initialAdapter() types.SttAdapter {
	if m.cfg.Backend == "http" {
		return m.http
	}
	return m.local
}

func (m *Manager) candidateOrder() []types.SttAdapter {
	if m.cfg.Backend == "http" {
		return []types.SttAdapter{m.http, m.local}
	}
	return []types.SttAdapter{m.local, m.http}
}

func (m *Manager) Name() types.SttBackendName {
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

func (m *Manager) Transcribe(ctx context.Context, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	var errs []string
	for _, adapter := range m.candidateOrder() {
		if ctx.Err() != nil {
			return types.TranscribeResult{}, ctx.Err()
		}
		if !adapter.IsAvailable(ctx) {
			continue
		}
		res, err := adapter.Transcribe(ctx, audioBytes, opts)
		if err == nil {
			m.mu.Lock()
			m.current = adapter
			m.mu.Unlock()
			return res, nil
		}
		if ctx.Err() != nil {
			return types.TranscribeResult{}, err
		}
		errs = append(errs, fmt.Sprintf("%s: %v", adapter.Name(), err))
	}
	if len(errs) > 0 {
		return types.TranscribeResult{}, fmt.Errorf("all STT backends failed (%s)", strings.Join(errs, "; "))
	}
	return types.TranscribeResult{}, fmt.Errorf("no available STT backend found")
}

func (m *Manager) Status() types.SttWorkerStatus {
	ls := m.local.Status()
	if ls.Warm {
		return ls
	}
	m.mu.Lock()
	cur := m.current
	m.mu.Unlock()
	return cur.Status()
}

func (m *Manager) Unload(ctx context.Context) error {
	_ = m.local.Unload(ctx)
	_ = m.http.Unload(ctx)
	return nil
}
