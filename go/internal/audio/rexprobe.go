package audio

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

var (
	reKeyValue     = regexp.MustCompile(`^([a-zA-Z0-9_-]+)\s*(?::\s*|\s+)(.*)$`)
	reStreamOwner  = regexp.MustCompile(`(?i)^(.*?)\s*\(\s*streaming\s*:\s*([a-zA-Z0-9]+)\s*\)\s*$`)
	reSafeWorkerID = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
)

func parseYesNo(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "yes", "true", "1":
		return true
	default:
		return false
	}
}

func isNoneValue(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", "none", "-", "no", "false":
		return true
	default:
		return false
	}
}

func ParseRexSpeakerStatus(stdout string) types.RexSpeakerStatus {
	var st types.RexSpeakerStatus
	recognized := false

	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		m := reKeyValue.FindStringSubmatch(line)
		if len(m) != 3 {
			continue
		}
		key := strings.ToLower(m[1])
		val := strings.TrimSpace(m[2])

		switch key {
		case "backend":
			recognized = true
		case "ready":
			recognized = true
			st.Ready = parseYesNo(val)
		case "device":
			recognized = true
			if !isNoneValue(val) {
				st.Device = val
			}
		case "playing":
			recognized = true
			st.Playing = parseYesNo(val)
		case "streaming":
			recognized = true
			st.Streaming = parseYesNo(val)
		case "source", "owner", "client", "client_id", "clientid":
			recognized = true
			if !isNoneValue(val) {
				if sm := reStreamOwner.FindStringSubmatch(val); len(sm) == 3 {
					rawClient := strings.TrimSpace(sm[1])
					if !isNoneValue(rawClient) {
						st.ClientID = rawClient
					}
					st.Streaming = parseYesNo(sm[2])
				} else {
					st.Streaming = true
					st.ClientID = val
				}
			}
		}
	}

	if !recognized {
		return types.RexSpeakerStatus{}
	}
	st.Available = true
	return st
}

func isTakenOverRexAgent(runID string, lookup func(string) string) bool {
	if !reSafeWorkerID.MatchString(runID) {
		return false
	}
	stateDir := strings.TrimSpace(lookup("REX_AGENTS_STATE_DIR"))
	if stateDir == "" {
		if xdg := strings.TrimSpace(lookup("XDG_STATE_HOME")); xdg != "" {
			stateDir = filepath.Join(xdg, "rex-agents")
		} else {
			home := strings.TrimSpace(lookup("HOME"))
			if home == "" {
				home, _ = os.UserHomeDir()
			}
			if home == "" {
				return false
			}
			stateDir = filepath.Join(home, ".local", "state", "rex-agents")
		}
	}
	_, err := os.Stat(filepath.Join(stateDir, "workers", runID, "taken_over"))
	return err == nil
}

func IsWorkerPaneEnv(lookup func(string) string) bool {
	truthy := func(k string) bool {
		v := strings.ToLower(strings.TrimSpace(lookup(k)))
		return v != "" && v != "0" && v != "false" && v != "no"
	}
	if truthy("REX_VOICE_ALLOW_WORKER") {
		return false
	}
	if truthy("REX_AGENT_WORKER") || truthy("REX_AGENTS_WORKER") || truthy("REX_WORKER") || strings.TrimSpace(lookup("REX_WORKER_ID")) != "" {
		return true
	}
	role := strings.ToLower(strings.TrimSpace(lookup("REX_AGENT_ROLE")))
	if role == "worker" {
		return true
	}
	lc := strings.ToLower(strings.TrimSpace(lookup("REX_AGENT_LIFECYCLE")))
	if lc == "persistent" {
		return false
	}
	runID := strings.TrimSpace(lookup("REX_AGENT_RUN_ID"))
	if runID != "" && isTakenOverRexAgent(runID, lookup) {
		return false
	}
	if lc == "worker" || lc == "ephemeral" {
		return true
	}
	return truthy("REX_AGENT_RUN_ID")
}

func ResolveRexBin(configured string) string {
	if c := strings.TrimSpace(configured); c != "" {
		return c
	}
	if envBin := strings.TrimSpace(os.Getenv("REX_BIN")); envBin != "" {
		if _, err := os.Stat(envBin); err == nil {
			return envBin
		}
	}
	if p, err := exec.LookPath("rex"); err == nil {
		return p
	}
	home, _ := os.UserHomeDir()
	known := []string{
		filepath.Join(home, "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"),
		"/Applications/Rex.app/Contents/MacOS/rex",
		"/opt/homebrew/bin/rex",
		"/usr/local/bin/rex",
	}
	for _, cand := range known {
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	return "rex"
}

func cleanRexEnv() []string {
	env := os.Environ()
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if strings.HasPrefix(kv, "REX_BLOCK=") || strings.HasPrefix(kv, "REX_SESSION=") || strings.HasPrefix(kv, "REX_WINDOW=") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

type RexProbe struct {
	rexBin  string
	timeout time.Duration
}

func NewRexProbe(rexBin string) *RexProbe {
	return &RexProbe{
		rexBin:  ResolveRexBin(rexBin),
		timeout: 1500 * time.Millisecond,
	}
}

func (r *RexProbe) run(ctx context.Context, args ...string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	cmd := exec.CommandContext(cctx, r.rexBin, args...)
	cmd.Env = cleanRexEnv()
	out, err := cmd.Output()
	return string(out), err
}

func (r *RexProbe) GetSpeakerStatus(ctx context.Context) (types.RexSpeakerStatus, error) {
	var sessionIDs []string
	if out, err := r.run(ctx, "api", "call", "session.list", "--color", "never", "--autostart=false"); err == nil {
		var parsed struct {
			Sessions []struct {
				SessionID string `json:"session_id"`
			} `json:"sessions"`
		}
		if json.Unmarshal([]byte(out), &parsed) == nil {
			for _, s := range parsed.Sessions {
				if id := strings.TrimSpace(s.SessionID); id != "" {
					sessionIDs = append(sessionIDs, id)
				}
			}
		}
	}

	if len(sessionIDs) > 0 {
		results := make([]types.RexSpeakerStatus, len(sessionIDs))
		var wg sync.WaitGroup
		for i, id := range sessionIDs {
			wg.Add(1)
			go func(idx int, sid string) {
				defer wg.Done()
				if out, err := r.run(ctx, "speaker", "status", "-s", sid, "--color", "never", "--autostart=false"); err == nil {
					results[idx] = ParseRexSpeakerStatus(out)
				}
			}(i, id)
		}
		wg.Wait()

		for _, st := range results {
			if st.Available && st.Streaming {
				return st, nil
			}
		}
		for _, st := range results {
			if st.Available && st.Ready {
				return st, nil
			}
		}
		for _, st := range results {
			if st.Available {
				return st, nil
			}
		}
	}

	out, err := r.run(ctx, "speaker", "status", "--color", "never", "--autostart=false")
	if err != nil {
		return types.RexSpeakerStatus{}, nil
	}
	return ParseRexSpeakerStatus(out), nil
}
