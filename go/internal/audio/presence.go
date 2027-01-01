package audio

import (
	"context"
	"encoding/json"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

type RawDesktopSignals struct {
	ScreenLocked     bool  `json:"screenLocked"`
	OnConsole        bool  `json:"onConsole"`
	LidClosed        *bool `json:"lidClosed,omitempty"`
	OnlineDisplays   *int  `json:"onlineDisplays,omitempty"`
	ExternalDisplays *int  `json:"externalDisplays,omitempty"`
	AnyDisplayAwake  *bool `json:"anyDisplayAwake,omitempty"`
	IdleSeconds      *int  `json:"idleSeconds,omitempty"`
	MicInUse         *bool `json:"micInUse,omitempty"`
}

var UnsupportedPresence = types.DesktopPresenceStatus{
	Available: false,
	Active:    false,
	Reason:    "unsupported",
}

func EvaluateDesktopPresence(raw RawDesktopSignals, opts *types.DesktopPresenceOptions) types.DesktopPresenceStatus {
	idleThreshold := 300
	suppressMic := true
	if opts != nil {
		if opts.IdleThresholdSec > 0 {
			idleThreshold = opts.IdleThresholdSec
		}
		if opts.SuppressDuringMicUse != nil {
			suppressMic = *opts.SuppressDuringMicUse
		}
	}

	st := types.DesktopPresenceStatus{
		Available:        true,
		ScreenLocked:     raw.ScreenLocked,
		OnConsole:        raw.OnConsole,
		LidClosed:        raw.LidClosed,
		OnlineDisplays:   raw.OnlineDisplays,
		ExternalDisplays: raw.ExternalDisplays,
		AnyDisplayAwake:  raw.AnyDisplayAwake,
		IdleSeconds:      raw.IdleSeconds,
		MicInUse:         raw.MicInUse,
	}

	if raw.ScreenLocked {
		st.Active = false
		st.Reason = "screen-locked"
		return st
	}
	if !raw.OnConsole {
		st.Active = false
		st.Reason = "off-console"
		return st
	}
	if raw.AnyDisplayAwake != nil && !*raw.AnyDisplayAwake {
		st.Active = false
		st.Reason = "display-asleep"
		return st
	}
	if raw.LidClosed != nil && *raw.LidClosed && raw.ExternalDisplays != nil && *raw.ExternalDisplays == 0 {
		st.Active = false
		st.Reason = "lid-closed"
		return st
	}
	if suppressMic && raw.MicInUse != nil && *raw.MicInUse {
		st.Active = false
		st.Reason = "mic-in-use"
		return st
	}
	if raw.IdleSeconds != nil && *raw.IdleSeconds >= idleThreshold {
		st.Active = false
		st.Reason = "idle"
		return st
	}
	st.Active = true
	st.Reason = "active"
	return st
}

func ParseNativePresenceJSON(stdout string) (*RawDesktopSignals, bool) {
	var raw map[string]any
	if err := json.Unmarshal([]byte(stdout), &raw); err != nil {
		return nil, false
	}
	if _, ok := raw["screenLocked"].(bool); !ok {
		return nil, false
	}
	if _, ok := raw["onConsole"].(bool); !ok {
		return nil, false
	}
	var signals RawDesktopSignals
	if err := json.Unmarshal([]byte(stdout), &signals); err != nil {
		return nil, false
	}
	return &signals, true
}

var (
	reScreenLocked = regexp.MustCompile(`(?i)"CGSSessionScreenIsLocked"\s*=\s*(Yes|No|true|false|1|0)`)
	reOnConsole    = regexp.MustCompile(`(?i)"kCGSSessionOnConsoleKey"\s*=\s*(Yes|No|true|false|1|0)`)
	reLoginDone    = regexp.MustCompile(`(?i)"kCGSessionLoginDoneKey"\s*=\s*(Yes|No|true|false|1|0)`)
	reHidIdle      = regexp.MustCompile(`"HIDIdleTime"\s*=\s*(\d+)`)
)

func matchBoolWord(s string) bool {
	s = strings.ToLower(strings.TrimSpace(s))
	return s == "yes" || s == "true" || s == "1"
}

func ParseConsoleUsersPresence(stdout string) (recognized, screenLocked, onConsole bool) {
	if !strings.Contains(stdout, "IOConsoleUsers") {
		return false, false, false
	}
	if m := reScreenLocked.FindStringSubmatch(stdout); len(m) == 2 {
		screenLocked = matchBoolWord(m[1])
	}
	if m := reOnConsole.FindStringSubmatch(stdout); len(m) == 2 {
		onConsole = matchBoolWord(m[1])
	}
	loginDone := true
	if m := reLoginDone.FindStringSubmatch(stdout); len(m) == 2 {
		loginDone = matchBoolWord(m[1])
	}
	return true, screenLocked, onConsole && loginDone
}

func ParseHidIdleSeconds(stdout string) *int {
	m := reHidIdle.FindStringSubmatch(stdout)
	if len(m) != 2 {
		return nil
	}
	ns, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || ns < 0 {
		return nil
	}
	sec := int(ns / 1_000_000_000)
	return &sec
}

type DesktopPresenceProbeOptions struct {
	NativePlayerBin      string
	IdleThresholdSec     int
	SuppressDuringMicUse bool
	CacheTTL             time.Duration
	Timeout              time.Duration
}

type DesktopPresenceProbe struct {
	nativePlayerBin      string
	idleThresholdSec     int
	suppressDuringMicUse bool
	cacheTTL             time.Duration
	timeout              time.Duration

	mu       sync.Mutex
	cachedAt time.Time
	cached   *types.DesktopPresenceStatus
}

func NewDesktopPresenceProbe(opts DesktopPresenceProbeOptions) *DesktopPresenceProbe {
	idle := opts.IdleThresholdSec
	if idle <= 0 {
		idle = 300
	}
	ttl := opts.CacheTTL
	if ttl <= 0 {
		ttl = 2 * time.Second
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = time.Second
	}
	return &DesktopPresenceProbe{
		nativePlayerBin:      opts.NativePlayerBin,
		idleThresholdSec:     idle,
		suppressDuringMicUse: opts.SuppressDuringMicUse,
		cacheTTL:             ttl,
		timeout:              timeout,
	}
}

func (p *DesktopPresenceProbe) GetStatus(ctx context.Context, override *types.DesktopPresenceOptions) (types.DesktopPresenceStatus, error) {
	if runtime.GOOS != "darwin" {
		return UnsupportedPresence, nil
	}

	p.mu.Lock()
	threshold := p.idleThresholdSec
	suppressMic := p.suppressDuringMicUse
	if override != nil {
		if override.IdleThresholdSec > 0 {
			threshold = override.IdleThresholdSec
		}
		if override.SuppressDuringMicUse != nil {
			suppressMic = *override.SuppressDuringMicUse
		}
	}
	if override == nil && p.cached != nil && time.Since(p.cachedAt) < p.cacheTTL {
		st := *p.cached
		p.mu.Unlock()
		return st, nil
	}
	p.mu.Unlock()

	evalOpts := &types.DesktopPresenceOptions{
		IdleThresholdSec:     threshold,
		SuppressDuringMicUse: &suppressMic,
	}

	if nativeBin := ResolveNativePlayerBin(p.nativePlayerBin); nativeBin != "" {
		cctx, cancel := context.WithTimeout(ctx, p.timeout)
		out, err := exec.CommandContext(cctx, nativeBin, "--presence").Output()
		cancel()
		if err == nil {
			if raw, ok := ParseNativePresenceJSON(string(out)); ok {
				st := EvaluateDesktopPresence(*raw, evalOpts)
				if override == nil {
					p.mu.Lock()
					p.cached = &st
					p.cachedAt = time.Now()
					p.mu.Unlock()
				}
				return st, nil
			}
		}
	}

	cctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()
	rootOut, err := exec.CommandContext(cctx, "/usr/sbin/ioreg", "-n", "Root", "-d1").Output()
	if err != nil {
		return UnsupportedPresence, nil
	}
	recognized, locked, onConsole := ParseConsoleUsersPresence(string(rootOut))
	if !recognized {
		return UnsupportedPresence, nil
	}
	hidOut, _ := exec.CommandContext(cctx, "/usr/sbin/ioreg", "-c", "IOHIDSystem", "-r", "-d", "4").Output()
	st := EvaluateDesktopPresence(RawDesktopSignals{
		ScreenLocked: locked,
		OnConsole:    onConsole,
		IdleSeconds:  ParseHidIdleSeconds(string(hidOut)),
	}, evalOpts)
	if override == nil {
		p.mu.Lock()
		p.cached = &st
		p.cachedAt = time.Now()
		p.mu.Unlock()
	}
	return st, nil
}
