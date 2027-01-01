package audio

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/enkelm/rex-voice/internal/types"
)

func ResolveNativePlayerBin(configured string) string {
	if c := strings.TrimSpace(configured); c != "" {
		if abs, err := filepath.Abs(c); err == nil {
			if st, err := os.Stat(abs); err == nil && !st.IsDir() {
				return abs
			}
		}
	}

	candidates := []string{}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "rex-voice-play"),
			filepath.Join(exeDir, "..", "bin", "rex-voice-play"),
			filepath.Join(exeDir, "..", "..", "bin", "rex-voice-play"),
		)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "bin", "rex-voice-play"),
			filepath.Join(cwd, "..", "bin", "rex-voice-play"),
		)
	}
	if p, err := exec.LookPath("rex-voice-play"); err == nil {
		candidates = append(candidates, p)
	}

	for _, cand := range candidates {
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand
		}
	}
	return ""
}

func ListAudioDevices(ctx context.Context, nativePlayerBin string) []types.AudioDeviceInfo {
	bin := ResolveNativePlayerBin(nativePlayerBin)
	if bin == "" {
		return []types.AudioDeviceInfo{}
	}
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, bin, "--list-devices").Output()
	if err != nil {
		return []types.AudioDeviceInfo{}
	}
	var devices []types.AudioDeviceInfo
	if err := json.Unmarshal(out, &devices); err != nil {
		return []types.AudioDeviceInfo{}
	}
	if devices == nil {
		return []types.AudioDeviceInfo{}
	}
	return devices
}

var afinfoDurationRe = regexp.MustCompile(`(?i)estimated duration:\s*([0-9]+(?:\.[0-9]+)?)\s*sec`)

func ProbeAudioDurationMs(filePath string) int {
	st, err := os.Stat(filePath)
	if err != nil || st.Size() == 0 {
		return 0
	}

	f, err := os.Open(filePath)
	if err == nil {
		readLen := min(st.Size(), int64(65536))
		buf := make([]byte, readLen)
		n, _ := io.ReadFull(f, buf)
		_ = f.Close()
		if n > 0 {
			if ms, ok := ParseWavDurationMs(buf[:n], st.Size()); ok {
				return ms
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	if runtime.GOOS == "darwin" {
		if out, err := exec.CommandContext(ctx, "/usr/bin/afinfo", filePath).Output(); err == nil {
			if m := afinfoDurationRe.FindSubmatch(out); len(m) == 2 {
				if secs, err := strconv.ParseFloat(string(m[1]), 64); err == nil && secs >= 0 {
					return int(math.Round(secs * 1000.0))
				}
			}
		}
	}

	if out, err := exec.CommandContext(ctx, "ffprobe",
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		filePath,
	).Output(); err == nil {
		if secs, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64); err == nil && secs >= 0 {
			return int(math.Round(secs * 1000.0))
		}
	}
	return 0
}

type PlayerOptions struct {
	NativePlayerBin string
	DefaultDevice   string
	KillGrace       time.Duration
}

type Player struct {
	nativePlayerBin string
	defaultDevice   string
	killGrace       time.Duration

	mu        sync.Mutex
	activeCmd *exec.Cmd
	stopping  bool
}

func NewPlayer(opts PlayerOptions) *Player {
	grace := opts.KillGrace
	if grace <= 0 {
		grace = 750 * time.Millisecond
	}
	return &Player{
		nativePlayerBin: opts.NativePlayerBin,
		defaultDevice:   opts.DefaultDevice,
		killGrace:       grace,
	}
}

func (p *Player) IsPlaying() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.activeCmd != nil
}

func (p *Player) Stop() {
	p.mu.Lock()
	cmd := p.activeCmd
	if cmd == nil {
		p.mu.Unlock()
		return
	}
	p.stopping = true
	proc := cmd.Process
	p.mu.Unlock()

	if proc == nil {
		return
	}
	_ = proc.Signal(syscall.SIGTERM)
	go func() {
		time.Sleep(p.killGrace)
		p.mu.Lock()
		stillSame := p.activeCmd == cmd
		p.mu.Unlock()
		if stillSame {
			_ = proc.Kill()
		}
	}()
}

func (p *Player) Play(ctx context.Context, audioPath string, opts types.AudioPlayOptions) error {
	if ctx.Err() != nil {
		return nil
	}
	if p.IsPlaying() {
		p.Stop()
	}

	device := opts.Device
	if device == "" {
		device = p.defaultDevice
	}
	bin, args := p.resolveCommand(audioPath, device, opts.DuckLevel)
	cmd := exec.Command(bin, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Start(); err != nil {
		return err
	}

	p.mu.Lock()
	p.activeCmd = cmd
	p.stopping = false
	p.mu.Unlock()

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	var waitErr error
	select {
	case waitErr = <-done:
	case <-ctx.Done():
		p.Stop()
		waitErr = <-done
	}

	p.mu.Lock()
	wasStopping := p.stopping
	if p.activeCmd == cmd {
		p.activeCmd = nil
	}
	p.mu.Unlock()

	if waitErr == nil || wasStopping || ctx.Err() != nil {
		return nil
	}
	detail := strings.TrimSpace(stderr.String())
	if detail == "" {
		detail = waitErr.Error()
	}
	return fmt.Errorf("audio playback failed (%s): %s", bin, detail)
}

func (p *Player) resolveCommand(audioPath, device string, duckLevel *float64) (string, []string) {
	if runtime.GOOS == "darwin" {
		if nativeBin := ResolveNativePlayerBin(p.nativePlayerBin); nativeBin != "" {
			var args []string
			if device != "" {
				args = append(args, "--device", device)
			}
			if duckLevel != nil && !math.IsNaN(*duckLevel) && !math.IsInf(*duckLevel, 0) && *duckLevel >= 0 && *duckLevel < 1 {
				args = append(args, "--duck", fmt.Sprintf("%.2f", *duckLevel))
			}
			args = append(args, audioPath)
			return nativeBin, args
		}
		return "/usr/bin/afplay", []string{audioPath}
	}
	return "ffplay", []string{"-nodisp", "-autoexit", "-loglevel", "quiet", audioPath}
}
