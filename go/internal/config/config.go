package config

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/enkelm/rex-voice/internal/types"
)

func DefaultDataDir() string {
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_DATA_DIR")); v != "" {
		return v
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); xdg != "" {
		return filepath.Join(xdg, "rex-voice")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "share", "rex-voice")
}

func DefaultConfigPath() string {
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_CONFIG")); v != "" {
		return v
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
		return filepath.Join(xdg, "rex-voice", "config.json")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "rex-voice", "config.json")
}

func envString(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}

func envOptInt(key string) *int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return nil
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return nil
	}
	return &n
}

func envDuckLevel(key string, fallback float64) float64 {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 || f > 1 {
		return fallback
	}
	return f
}

func Default(dataDir string) types.RexVoiceConfig {
	if dataDir == "" {
		dataDir = DefaultDataDir()
	}
	mode := types.ModeAuto
	if m := strings.TrimSpace(os.Getenv("REX_VOICE_MODE")); types.IsValidMode(m) {
		mode = types.VoiceMode(m)
	}

	desktopPresence := os.Getenv("REX_VOICE_DESKTOP_PRESENCE") != "0"
	suppressDuringMic := os.Getenv("REX_VOICE_SUPPRESS_DURING_MIC") != "0"
	duckOtherAudio := os.Getenv("REX_VOICE_DUCK_OTHER_AUDIO") != "0"
	duckLevel := envDuckLevel("REX_VOICE_DUCK_LEVEL", 0.25)

	subagentMode := types.SubagentModeSuppress
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("REX_VOICE_SUBAGENT_MODE"))); types.IsValidSubagentMode(v) {
		subagentMode = types.SubagentMode(v)
	}
	subagentCue := types.CueDone
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("REX_VOICE_SUBAGENT_CUE"))); types.IsValidCueName(v) {
		subagentCue = types.CueName(v)
	}

	return types.RexVoiceConfig{
		Host:       envString("REX_VOICE_HOST", "127.0.0.1"),
		Port:       envInt("REX_VOICE_PORT", 47821),
		SocketPath: envString("REX_VOICE_SOCKET", filepath.Join(dataDir, "rex-voice.sock")),
		DataDir:    dataDir,
		Mode:       mode,
		TTS: types.TtsConfig{
			Backend:       envString("REX_VOICE_TTS_BACKEND", "auto"),
			IdleTimeoutMs: envInt("REX_VOICE_IDLE_TIMEOUT_MS", 180_000),
			DefaultVoice:  envString("REX_VOICE_DEFAULT_VOICE", ""),
			AgentVoices: map[string]string{
				"claude": "alba",
				"codex":  "marius",
				"pi":     "fantine",
				"agy":    "cosette",
			},
			PocketTtsBin:  envString("REX_VOICE_POCKET_TTS_BIN", ""),
			PocketTtsPort: envInt("REX_VOICE_POCKET_TTS_PORT", 47822),
			KokoroBin:     envString("REX_VOICE_KOKORO_BIN", ""),
			KokoroPort:    envInt("REX_VOICE_KOKORO_PORT", 47823),
			HTTPURL:       envString("REX_VOICE_TTS_HTTP_URL", ""),
			HTTPAPIKey:    envString("REX_VOICE_TTS_HTTP_API_KEY", ""),
			HTTPModel:     envString("REX_VOICE_TTS_HTTP_MODEL", "kokoro"),
			SayVoice:      envString("REX_VOICE_SAY_VOICE", ""),
			SayRate:       envOptInt("REX_VOICE_SAY_RATE"),
		},
		STT: types.SttConfig{
			Backend:       envString("REX_VOICE_STT_BACKEND", "auto"),
			IdleTimeoutMs: envInt("REX_VOICE_STT_IDLE_TIMEOUT_MS", 180_000),
			HTTPURL:       envString("REX_VOICE_STT_HTTP_URL", ""),
			HTTPAPIKey:    envString("REX_VOICE_STT_HTTP_API_KEY", ""),
			HTTPModel:     envString("REX_VOICE_STT_HTTP_MODEL", "whisper-1"),
			LocalBin:      envString("REX_VOICE_STT_LOCAL_BIN", ""),
			LocalModel:    envString("REX_VOICE_STT_LOCAL_MODEL", ""),
			LocalPort:     envInt("REX_VOICE_STT_LOCAL_PORT", 47824),
			Language:      envString("REX_VOICE_STT_LANGUAGE", ""),
		},
		Ntfy: types.NtfyConfig{
			Enabled:     strings.TrimSpace(os.Getenv("REX_VOICE_NTFY_TOPIC")) != "",
			ServerURL:   envString("REX_VOICE_NTFY_SERVER", "https://ntfy.sh"),
			Topic:       envString("REX_VOICE_NTFY_TOPIC", ""),
			Token:       envString("REX_VOICE_NTFY_TOKEN", ""),
			Priority:    "high",
			ClipBaseURL: envString("REX_VOICE_CLIP_BASE_URL", ""),
		},
		Audio: types.AudioConfig{
			CatchupOnRexReconnect:   false,
			AnnounceSource:          "on-change",
			SubagentMode:            subagentMode,
			SubagentCue:             subagentCue,
			MaxClips:                500,
			DesktopPresenceInAuto:   &desktopPresence,
			DesktopIdleThresholdSec: envInt("REX_VOICE_DESKTOP_IDLE_SEC", 300),
			SuppressDuringMicUse:    &suppressDuringMic,
			DuckOtherAudio:          &duckOtherAudio,
			DuckLevel:               &duckLevel,
		},
		Summarize: types.SummarizeConfig{
			MaxDirectChars: 320,
			MaxSpokenChars: 420,
			Command:        envString("REX_VOICE_SUMMARIZE_CMD", ""),
			URL:            envString("REX_VOICE_SUMMARIZE_URL", ""),
			Model:          envString("REX_VOICE_SUMMARIZE_MODEL", ""),
			APIKey:         envString("REX_VOICE_SUMMARIZE_API_KEY", ""),
			Prompt:         envString("REX_VOICE_SUMMARIZE_PROMPT", ""),
			TimeoutMs:      envInt("REX_VOICE_SUMMARIZE_TIMEOUT_MS", 0),
		},
	}
}

func Load(configPath string) types.RexVoiceConfig {
	if configPath == "" {
		configPath = DefaultConfigPath()
	}
	base := Default("")
	rawBytes, err := os.ReadFile(configPath)
	if err != nil {
		return base
	}

	// Preserve default agentVoices map across partial JSON unmarshal.
	defaultVoices := make(map[string]string, len(base.TTS.AgentVoices))
	for k, v := range base.TTS.AgentVoices {
		defaultVoices[k] = v
	}

	cfg := base
	cfg.TTS.AgentVoices = map[string]string{}
	if err := json.Unmarshal(rawBytes, &cfg); err != nil {
		return base
	}

	mergedVoices := defaultVoices
	for k, v := range cfg.TTS.AgentVoices {
		mergedVoices[k] = v
	}
	cfg.TTS.AgentVoices = mergedVoices

	if cfg.DataDir == "" {
		cfg.DataDir = base.DataDir
	}
	if cfg.SocketPath == "" {
		cfg.SocketPath = filepath.Join(cfg.DataDir, "rex-voice.sock")
	}
	if cfg.Host == "" {
		cfg.Host = base.Host
	}
	if cfg.Port <= 0 {
		cfg.Port = base.Port
	}
	if !types.IsValidMode(string(cfg.Mode)) {
		cfg.Mode = base.Mode
	}
	if cfg.Audio.MaxClips <= 0 {
		cfg.Audio.MaxClips = base.Audio.MaxClips
	}
	if cfg.Audio.AnnounceSource == "" {
		cfg.Audio.AnnounceSource = base.Audio.AnnounceSource
	}
	if !types.IsValidSubagentMode(strings.ToLower(strings.TrimSpace(string(cfg.Audio.SubagentMode)))) {
		cfg.Audio.SubagentMode = base.Audio.SubagentMode
	} else {
		cfg.Audio.SubagentMode = types.SubagentMode(strings.ToLower(strings.TrimSpace(string(cfg.Audio.SubagentMode))))
	}
	if !types.IsValidCueName(strings.ToLower(strings.TrimSpace(string(cfg.Audio.SubagentCue)))) {
		cfg.Audio.SubagentCue = base.Audio.SubagentCue
	} else {
		cfg.Audio.SubagentCue = types.CueName(strings.ToLower(strings.TrimSpace(string(cfg.Audio.SubagentCue))))
	}
	if cfg.Audio.DesktopPresenceInAuto == nil {
		cfg.Audio.DesktopPresenceInAuto = base.Audio.DesktopPresenceInAuto
	}
	if cfg.Audio.SuppressDuringMicUse == nil {
		cfg.Audio.SuppressDuringMicUse = base.Audio.SuppressDuringMicUse
	}
	if cfg.Audio.DuckOtherAudio == nil {
		cfg.Audio.DuckOtherAudio = base.Audio.DuckOtherAudio
	}
	if cfg.Audio.DuckLevel == nil || math.IsNaN(*cfg.Audio.DuckLevel) || math.IsInf(*cfg.Audio.DuckLevel, 0) || *cfg.Audio.DuckLevel < 0 || *cfg.Audio.DuckLevel > 1 {
		cfg.Audio.DuckLevel = base.Audio.DuckLevel
	}
	if cfg.Audio.DesktopIdleThresholdSec <= 0 {
		cfg.Audio.DesktopIdleThresholdSec = base.Audio.DesktopIdleThresholdSec
	}
	if cfg.Ntfy.ServerURL == "" {
		cfg.Ntfy.ServerURL = base.Ntfy.ServerURL
	}
	if cfg.Ntfy.Priority == "" {
		cfg.Ntfy.Priority = base.Ntfy.Priority
	}
	if cfg.Summarize.MaxDirectChars <= 0 {
		cfg.Summarize.MaxDirectChars = base.Summarize.MaxDirectChars
	}
	if cfg.Summarize.MaxSpokenChars <= 0 {
		cfg.Summarize.MaxSpokenChars = base.Summarize.MaxSpokenChars
	}

	// Environment variable overrides take precedence over config.json.
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_HOST")); v != "" {
		cfg.Host = v
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_PORT")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			cfg.Port = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_DATA_DIR")); v != "" {
		cfg.DataDir = v
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_SOCKET")); v != "" {
		cfg.SocketPath = v
	}
	if m := strings.TrimSpace(os.Getenv("REX_VOICE_MODE")); types.IsValidMode(m) {
		cfg.Mode = types.VoiceMode(m)
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_TTS_BACKEND")); v != "" {
		cfg.TTS.Backend = v
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_DEFAULT_VOICE")); v != "" {
		cfg.TTS.DefaultVoice = v
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_NTFY_TOPIC")); v != "" {
		cfg.Ntfy.Enabled = true
		cfg.Ntfy.Topic = v
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_CLIP_BASE_URL")); v != "" {
		cfg.Ntfy.ClipBaseURL = v
	}
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("REX_VOICE_SUBAGENT_MODE"))); types.IsValidSubagentMode(v) {
		cfg.Audio.SubagentMode = types.SubagentMode(v)
	}
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("REX_VOICE_SUBAGENT_CUE"))); types.IsValidCueName(v) {
		cfg.Audio.SubagentCue = types.CueName(v)
	}
	if v := os.Getenv("REX_VOICE_DESKTOP_PRESENCE"); v == "0" {
		f := false
		cfg.Audio.DesktopPresenceInAuto = &f
	}
	if v := os.Getenv("REX_VOICE_SUPPRESS_DURING_MIC"); v == "0" {
		f := false
		cfg.Audio.SuppressDuringMicUse = &f
	}
	if v := os.Getenv("REX_VOICE_DUCK_OTHER_AUDIO"); v == "0" {
		f := false
		cfg.Audio.DuckOtherAudio = &f
	} else if v == "1" {
		t := true
		cfg.Audio.DuckOtherAudio = &t
	}
	if v := strings.TrimSpace(os.Getenv("REX_VOICE_DUCK_LEVEL")); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0 && f <= 1 {
			cfg.Audio.DuckLevel = &f
		}
	}
	return cfg
}

func Save(cfg types.RexVoiceConfig, configPath string) error {
	if configPath == "" {
		configPath = DefaultConfigPath()
	}
	if err := os.MkdirAll(filepath.Dir(configPath), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := configPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, configPath)
}
