package daemon

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

const (
	defaultPromptTimeout = 120 * time.Second
	minPromptTimeout     = 10 * time.Millisecond
	maxPromptTimeout     = time.Hour
	defaultMaxHistory    = 200
)

type CreatePromptInput struct {
	Question  string
	Choices   []string
	TimeoutMs int
	Agent     string
	SessionID string
	BlockID   string
	Cwd       string
	ClipID    string
}

type PromptListFilter struct {
	Status   types.PromptStatus
	Limit    int
	HasLimit bool
}

type PromptRespondResult struct {
	OK     bool
	Reason string
	Prompt *types.PromptRecord
}

type PromptStore struct {
	mu       sync.Mutex
	order    []string
	prompts  map[string]*types.PromptRecord
	timers   map[string]*time.Timer
	waiters  map[string][]chan *types.PromptRecord
	onChange func(prompt types.PromptRecord, kind string)
}

func NewPromptStore(onChange func(prompt types.PromptRecord, kind string)) *PromptStore {
	return &PromptStore{
		prompts:  make(map[string]*types.PromptRecord),
		timers:   make(map[string]*time.Timer),
		waiters:  make(map[string][]chan *types.PromptRecord),
		onChange: onChange,
	}
}

func clonePrompt(p *types.PromptRecord) types.PromptRecord {
	cp := *p
	if len(p.Choices) > 0 {
		cp.Choices = append([]string(nil), p.Choices...)
	}
	return cp
}

func clampTimeout(ms int) time.Duration {
	if ms <= 0 {
		return defaultPromptTimeout
	}
	d := time.Duration(ms) * time.Millisecond
	if d < minPromptTimeout {
		return minPromptTimeout
	}
	if d > maxPromptTimeout {
		return maxPromptTimeout
	}
	return d
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (ps *PromptStore) Create(input CreatePromptInput) (types.PromptRecord, error) {
	q := strings.TrimSpace(input.Question)
	if q == "" {
		return types.PromptRecord{}, fmt.Errorf("prompt question must not be empty")
	}
	timeout := clampTimeout(input.TimeoutMs)
	now := time.Now().UTC()
	id := "prompt-" + randomHex(8)

	var choices []string
	for _, c := range input.Choices {
		if t := strings.TrimSpace(c); t != "" {
			choices = append(choices, t)
		}
	}
	agent := strings.TrimSpace(input.Agent)
	if agent == "" {
		agent = "rex-voice"
	}

	rec := &types.PromptRecord{
		ID:        id,
		CreatedAt: now.Format(time.RFC3339Nano),
		ExpiresAt: now.Add(timeout).Format(time.RFC3339Nano),
		Question:  q,
		Choices:   choices,
		Agent:     agent,
		SessionID: strings.TrimSpace(input.SessionID),
		BlockID:   strings.TrimSpace(input.BlockID),
		Cwd:       strings.TrimSpace(input.Cwd),
		ClipID:    strings.TrimSpace(input.ClipID),
		Status:    types.PromptPending,
	}

	ps.mu.Lock()
	ps.prompts[id] = rec
	ps.order = append(ps.order, id)
	ps.timers[id] = time.AfterFunc(timeout, func() {
		ps.expire(id)
	})
	ps.pruneResolvedLocked()
	snap := clonePrompt(rec)
	cb := ps.onChange
	ps.mu.Unlock()

	if cb != nil {
		cb(snap, "created")
	}
	return snap, nil
}

func (ps *PromptStore) expire(id string) {
	ps.mu.Lock()
	rec, ok := ps.prompts[id]
	if !ok || rec.Status != types.PromptPending {
		ps.mu.Unlock()
		return
	}
	delete(ps.timers, id)
	rec.Status = types.PromptTimedOut
	snap := clonePrompt(rec)
	ps.notifyWaitersLocked(id, snap)
	ps.pruneResolvedLocked()
	cb := ps.onChange
	ps.mu.Unlock()

	if cb != nil {
		cb(snap, "resolved")
	}
}

func (ps *PromptStore) AttachClip(id, clipID string) *types.PromptRecord {
	ps.mu.Lock()
	rec, ok := ps.prompts[id]
	if !ok {
		ps.mu.Unlock()
		return nil
	}
	rec.ClipID = clipID
	snap := clonePrompt(rec)
	cb := ps.onChange
	ps.mu.Unlock()

	if cb != nil {
		cb(snap, "updated")
	}
	return &snap
}

func (ps *PromptStore) Get(id string) *types.PromptRecord {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	rec, ok := ps.prompts[id]
	if !ok {
		return nil
	}
	snap := clonePrompt(rec)
	return &snap
}

func (ps *PromptStore) List(filter PromptListFilter) []types.PromptRecord {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	ps.pruneResolvedLocked()

	out := make([]types.PromptRecord, 0)
	for i := len(ps.order) - 1; i >= 0; i-- {
		rec, ok := ps.prompts[ps.order[i]]
		if !ok {
			continue
		}
		if filter.Status != "" && rec.Status != filter.Status {
			continue
		}
		out = append(out, clonePrompt(rec))
		if filter.HasLimit && filter.Limit >= 0 && len(out) >= filter.Limit {
			break
		}
	}
	return out
}

func (ps *PromptStore) Respond(id, answer, answeredBy string) PromptRespondResult {
	ps.mu.Lock()
	rec, ok := ps.prompts[id]
	if !ok {
		ps.mu.Unlock()
		return PromptRespondResult{OK: false, Reason: "not-found"}
	}
	if rec.Status != types.PromptPending {
		snap := clonePrompt(rec)
		ps.mu.Unlock()
		return PromptRespondResult{OK: false, Reason: "already-resolved", Prompt: &snap}
	}
	if t, ok := ps.timers[id]; ok {
		t.Stop()
		delete(ps.timers, id)
	}
	rec.Status = types.PromptAnswered
	rec.Answer = strings.TrimSpace(answer)
	rec.AnsweredAt = time.Now().UTC().Format(time.RFC3339Nano)
	if by := strings.TrimSpace(answeredBy); by != "" {
		rec.AnsweredBy = by
	}
	snap := clonePrompt(rec)
	ps.notifyWaitersLocked(id, snap)
	ps.pruneResolvedLocked()
	cb := ps.onChange
	ps.mu.Unlock()

	if cb != nil {
		cb(snap, "resolved")
	}
	return PromptRespondResult{OK: true, Prompt: &snap}
}

func (ps *PromptStore) Cancel(id string) *types.PromptRecord {
	ps.mu.Lock()
	rec, ok := ps.prompts[id]
	if !ok {
		ps.mu.Unlock()
		return nil
	}
	if rec.Status != types.PromptPending {
		snap := clonePrompt(rec)
		ps.mu.Unlock()
		return &snap
	}
	if t, ok := ps.timers[id]; ok {
		t.Stop()
		delete(ps.timers, id)
	}
	rec.Status = types.PromptCancelled
	snap := clonePrompt(rec)
	ps.notifyWaitersLocked(id, snap)
	ps.pruneResolvedLocked()
	cb := ps.onChange
	ps.mu.Unlock()

	if cb != nil {
		cb(snap, "resolved")
	}
	return &snap
}

func (ps *PromptStore) WaitForResolution(id string, timeoutMs int) *types.PromptRecord {
	ps.mu.Lock()
	rec, ok := ps.prompts[id]
	if !ok {
		ps.mu.Unlock()
		return nil
	}
	if rec.Status != types.PromptPending {
		snap := clonePrompt(rec)
		ps.mu.Unlock()
		return &snap
	}
	ch := make(chan *types.PromptRecord, 1)
	ps.waiters[id] = append(ps.waiters[id], ch)
	ps.mu.Unlock()

	if timeoutMs > 0 {
		timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
		defer timer.Stop()
		select {
		case res := <-ch:
			return res
		case <-timer.C:
			return ps.Get(id)
		}
	}
	return <-ch
}

func (ps *PromptStore) PendingCount() int {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	n := 0
	for _, rec := range ps.prompts {
		if rec.Status == types.PromptPending {
			n++
		}
	}
	return n
}

func (ps *PromptStore) Dispose() {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	for id, t := range ps.timers {
		t.Stop()
		delete(ps.timers, id)
	}
	for id, chs := range ps.waiters {
		var snap *types.PromptRecord
		if rec, ok := ps.prompts[id]; ok {
			s := clonePrompt(rec)
			snap = &s
		}
		for _, ch := range chs {
			select {
			case ch <- snap:
			default:
			}
		}
		delete(ps.waiters, id)
	}
}

func (ps *PromptStore) notifyWaitersLocked(id string, snap types.PromptRecord) {
	chs := ps.waiters[id]
	delete(ps.waiters, id)
	for _, ch := range chs {
		s := snap
		select {
		case ch <- &s:
		default:
		}
	}
}

func (ps *PromptStore) pruneResolvedLocked() {
	resolvedIDs := make([]string, 0)
	for _, id := range ps.order {
		if rec, ok := ps.prompts[id]; ok && rec.Status != types.PromptPending {
			resolvedIDs = append(resolvedIDs, id)
		}
	}
	excess := len(resolvedIDs) - defaultMaxHistory
	if excess <= 0 {
		return
	}
	toDrop := make(map[string]bool, excess)
	for i := 0; i < excess; i++ {
		id := resolvedIDs[i]
		toDrop[id] = true
		delete(ps.prompts, id)
		if t, ok := ps.timers[id]; ok {
			t.Stop()
			delete(ps.timers, id)
		}
	}
	kept := ps.order[:0]
	for _, id := range ps.order {
		if !toDrop[id] {
			kept = append(kept, id)
		}
	}
	ps.order = kept
}
