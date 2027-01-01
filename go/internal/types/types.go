package types

import "context"

type VoiceMode string

const (
	ModeOff  VoiceMode = "off"
	ModeOn   VoiceMode = "on"
	ModeAuto VoiceMode = "auto"
)

func IsValidMode(v string) bool {
	return v == string(ModeOff) || v == string(ModeOn) || v == string(ModeAuto)
}

type SubagentMode string

const (
	SubagentModeSuppress SubagentMode = "suppress"
	SubagentModeCue      SubagentMode = "cue"
	SubagentModeSpeak    SubagentMode = "speak"
)

func IsValidSubagentMode(v string) bool {
	switch SubagentMode(v) {
	case SubagentModeSuppress, SubagentModeCue, SubagentModeSpeak:
		return true
	default:
		return false
	}
}

type ClipStatus string

const (
	StatusQueued  ClipStatus = "queued"
	StatusPlaying ClipStatus = "playing"
	StatusPlayed  ClipStatus = "played"
	StatusUnheard ClipStatus = "unheard"
	StatusFailed  ClipStatus = "failed"
)

func IsValidClipStatus(v string) bool {
	switch ClipStatus(v) {
	case StatusQueued, StatusPlaying, StatusPlayed, StatusUnheard, StatusFailed:
		return true
	default:
		return false
	}
}

type TtsBackendName string

const (
	TtsPocket TtsBackendName = "pocket-tts"
	TtsKokoro TtsBackendName = "kokoro"
	TtsSay    TtsBackendName = "say"
	TtsHttp   TtsBackendName = "http"
)

type SttBackendName string

const (
	SttLocalWhisper SttBackendName = "local-whisper"
	SttHttp         SttBackendName = "http"
)

type AudioSink string

const (
	SinkRexSpeaker AudioSink = "rex-speaker"
	SinkLocal      AudioSink = "local"
	SinkUnheard    AudioSink = "unheard"
	SinkNone       AudioSink = "none"
)

type SpeakSource string

const (
	SourceMCP  SpeakSource = "mcp"
	SourceHook SpeakSource = "hook"
	SourceCLI  SpeakSource = "cli"
	SourceHTTP SpeakSource = "http"
)

type SpeakPriority string

const (
	PriorityAmbient SpeakPriority = "ambient"
	PriorityNormal  SpeakPriority = "normal"
	PriorityHigh    SpeakPriority = "high"
	PriorityUrgent  SpeakPriority = "urgent"
)

func IsValidPriority(v string) bool {
	switch SpeakPriority(v) {
	case PriorityAmbient, PriorityNormal, PriorityHigh, PriorityUrgent:
		return true
	default:
		return false
	}
}

type CondenseMode string

const (
	CondenseAuto   CondenseMode = "auto"
	CondenseAlways CondenseMode = "always"
	CondenseNever  CondenseMode = "never"
)

func IsValidCondenseMode(v string) bool {
	switch CondenseMode(v) {
	case CondenseAuto, CondenseAlways, CondenseNever:
		return true
	default:
		return false
	}
}

type SpeakStyle string

const (
	StyleMemo     SpeakStyle = "memo"
	StyleAlert    SpeakStyle = "alert"
	StyleBrief    SpeakStyle = "brief"
	StyleVerbatim SpeakStyle = "verbatim"
)

func IsValidSpeakStyle(v string) bool {
	switch SpeakStyle(v) {
	case StyleMemo, StyleAlert, StyleBrief, StyleVerbatim:
		return true
	default:
		return false
	}
}

type CueName string

const (
	CueInfo    CueName = "info"
	CueSuccess CueName = "success"
	CueWarn    CueName = "warn"
	CueError   CueName = "error"
	CuePrompt  CueName = "prompt"
	CueDone    CueName = "done"
)

var AllCueNames = []CueName{
	CueInfo,
	CueSuccess,
	CueWarn,
	CueError,
	CuePrompt,
	CueDone,
}

func IsValidCueName(v string) bool {
	switch CueName(v) {
	case CueInfo, CueSuccess, CueWarn, CueError, CuePrompt, CueDone:
		return true
	default:
		return false
	}
}

type ClipKind string

const (
	KindSpeech   ClipKind = "speech"
	KindBriefing ClipKind = "briefing"
	KindRead     ClipKind = "read"
	KindPrompt   ClipKind = "prompt"
)

func IsValidClipKind(v string) bool {
	switch ClipKind(v) {
	case KindSpeech, KindBriefing, KindRead, KindPrompt:
		return true
	default:
		return false
	}
}

type SpeechSegment struct {
	Text    string  `json:"text"`
	Voice   string  `json:"voice,omitempty"`
	PauseMs *int    `json:"pauseMs,omitempty"`
	Cue     CueName `json:"cue,omitempty"`
}

type ClipRecord struct {
	ID         string         `json:"id"`
	CreatedAt  string         `json:"createdAt"`
	Agent      string         `json:"agent"`
	SessionID  string         `json:"sessionId,omitempty"`
	BlockID    string         `json:"blockId,omitempty"`
	Cwd        string         `json:"cwd,omitempty"`
	Host       string         `json:"host"`
	Voice      string         `json:"voice,omitempty"`
	Backend    TtsBackendName `json:"backend,omitempty"`
	Text       string         `json:"text"`
	RawText    string         `json:"rawText,omitempty"`
	DurationMs *int           `json:"durationMs,omitempty"`
	AudioPath  string         `json:"audioPath,omitempty"`
	MimeType   string         `json:"mimeType"`
	Status     ClipStatus     `json:"status"`
	Sink       AudioSink      `json:"sink,omitempty"`
	TurnKey    string         `json:"turnKey,omitempty"`
	Source     SpeakSource    `json:"source,omitempty"`
	Kind       ClipKind       `json:"kind,omitempty"`
	Title      string         `json:"title,omitempty"`
	ReplaceKey string         `json:"replaceKey,omitempty"`
	Priority   SpeakPriority  `json:"priority,omitempty"`
	NotifiedAt string         `json:"notifiedAt,omitempty"`
	Error      string         `json:"error,omitempty"`
}

type SpeakRequest struct {
	Text       string          `json:"text"`
	RawText    string          `json:"rawText,omitempty"`
	Agent      string          `json:"agent,omitempty"`
	Voice      string          `json:"voice,omitempty"`
	SessionID  string          `json:"sessionId,omitempty"`
	BlockID    string          `json:"blockId,omitempty"`
	Cwd        string          `json:"cwd,omitempty"`
	TurnKey    string          `json:"turnKey,omitempty"`
	Priority   SpeakPriority   `json:"priority,omitempty"`
	Autoplay   *bool           `json:"autoplay,omitempty"`
	Source     SpeakSource     `json:"source,omitempty"`
	ForceSpeak bool            `json:"forceSpeak,omitempty"`
	Condense   CondenseMode    `json:"condense,omitempty"`
	Style      SpeakStyle      `json:"style,omitempty"`
	ReplaceKey string          `json:"replaceKey,omitempty"`
	TTLMs      int             `json:"ttlMs,omitempty"`
	Cue        CueName         `json:"cue,omitempty"`
	Segments   []SpeechSegment `json:"segments,omitempty"`
	Kind       ClipKind        `json:"kind,omitempty"`
	Title      string          `json:"title,omitempty"`
}

type SpeakResponse struct {
	Clip     ClipRecord `json:"clip"`
	AudioURL string     `json:"audioUrl"`
	Deduped  bool       `json:"deduped,omitempty"`
	Skipped  bool       `json:"skipped,omitempty"`
	Reason   string     `json:"reason,omitempty"`
}

type RexSpeakerStatus struct {
	Available bool   `json:"available"`
	Ready     bool   `json:"ready"`
	Device    string `json:"device,omitempty"`
	Streaming bool   `json:"streaming"`
	ClientID  string `json:"clientId,omitempty"`
	Playing   bool   `json:"playing"`
}

type DesktopPresenceStatus struct {
	Available        bool   `json:"available"`
	Active           bool   `json:"active"`
	ScreenLocked     bool   `json:"screenLocked"`
	OnConsole        bool   `json:"onConsole"`
	LidClosed        *bool  `json:"lidClosed,omitempty"`
	OnlineDisplays   *int   `json:"onlineDisplays,omitempty"`
	ExternalDisplays *int   `json:"externalDisplays,omitempty"`
	AnyDisplayAwake  *bool  `json:"anyDisplayAwake,omitempty"`
	IdleSeconds      *int   `json:"idleSeconds,omitempty"`
	MicInUse         *bool  `json:"micInUse,omitempty"`
	Reason           string `json:"reason"`
}

type ActiveRouteTarget string

const (
	RouteRexSpeaker ActiveRouteTarget = "rex-speaker"
	RouteLocal      ActiveRouteTarget = "local"
	RouteNtfy       ActiveRouteTarget = "ntfy"
	RouteSilent     ActiveRouteTarget = "silent"
)

type TtsWorkerStatus struct {
	Backend       TtsBackendName `json:"backend"`
	Warm          bool           `json:"warm"`
	PID           int            `json:"pid,omitempty"`
	RSSBytes      int64          `json:"rssBytes"`
	LastUsedAt    string         `json:"lastUsedAt,omitempty"`
	IdleTimeoutMs int            `json:"idleTimeoutMs"`
}

type SttWorkerStatus struct {
	Backend       SttBackendName `json:"backend"`
	Warm          bool           `json:"warm"`
	PID           int            `json:"pid,omitempty"`
	RSSBytes      int64          `json:"rssBytes"`
	LastUsedAt    string         `json:"lastUsedAt,omitempty"`
	IdleTimeoutMs int            `json:"idleTimeoutMs"`
}

type DaemonHealth struct {
	OK              bool                   `json:"ok"`
	PID             int                    `json:"pid"`
	UptimeMs        int64                  `json:"uptimeMs"`
	Mode            VoiceMode              `json:"mode"`
	Muted           bool                   `json:"muted"`
	PaneModes       map[string]VoiceMode   `json:"paneModes"`
	QueueLength     int                    `json:"queueLength"`
	UnheardCount    int                    `json:"unheardCount"`
	PendingPrompts  int                    `json:"pendingPrompts"`
	PlayingClipID   string                 `json:"playingClipId,omitempty"`
	TTS             TtsWorkerStatus        `json:"tts"`
	STT             *SttWorkerStatus       `json:"stt,omitempty"`
	RexSpeaker      RexSpeakerStatus       `json:"rexSpeaker"`
	DesktopPresence *DesktopPresenceStatus `json:"desktopPresence,omitempty"`
	ActiveRoute     ActiveRouteTarget      `json:"activeRoute,omitempty"`
	DataDir         string                 `json:"dataDir"`
	Port            int                    `json:"port"`
}

type TtsConfig struct {
	Backend       string            `json:"backend"`
	IdleTimeoutMs int               `json:"idleTimeoutMs"`
	DefaultVoice  string            `json:"defaultVoice,omitempty"`
	AgentVoices   map[string]string `json:"agentVoices"`
	PocketTtsBin  string            `json:"pocketTtsBin,omitempty"`
	PocketTtsPort int               `json:"pocketTtsPort,omitempty"`
	KokoroBin     string            `json:"kokoroBin,omitempty"`
	KokoroPort    int               `json:"kokoroPort,omitempty"`
	KokoroModel   string            `json:"kokoroModelDir,omitempty"`
	HTTPURL       string            `json:"httpUrl,omitempty"`
	HTTPAPIKey    string            `json:"httpApiKey,omitempty"`
	HTTPModel     string            `json:"httpModel,omitempty"`
	SayVoice      string            `json:"sayVoice,omitempty"`
	SayRate       *int              `json:"sayRate,omitempty"`
}

type SttConfig struct {
	Backend       string `json:"backend"`
	IdleTimeoutMs int    `json:"idleTimeoutMs"`
	HTTPURL       string `json:"httpUrl,omitempty"`
	HTTPAPIKey    string `json:"httpApiKey,omitempty"`
	HTTPModel     string `json:"httpModel,omitempty"`
	LocalBin      string `json:"localBin,omitempty"`
	LocalModel    string `json:"localModel,omitempty"`
	LocalPort     int    `json:"localPort,omitempty"`
	Language      string `json:"language,omitempty"`
}

type NtfyConfig struct {
	Enabled     bool   `json:"enabled"`
	ServerURL   string `json:"serverUrl"`
	Topic       string `json:"topic,omitempty"`
	Token       string `json:"token,omitempty"`
	Priority    string `json:"priority"`
	ClipBaseURL string `json:"clipBaseUrl,omitempty"`
}

type AudioConfig struct {
	CatchupOnRexReconnect   bool         `json:"catchupOnRexReconnect"`
	AnnounceSource          string       `json:"announceSource"`
	SubagentMode            SubagentMode `json:"subagentMode,omitempty"`
	SubagentCue             CueName      `json:"subagentCue,omitempty"`
	MaxClips                int          `json:"maxClips"`
	NativePlayerBin         string       `json:"nativePlayerBin,omitempty"`
	PreferDevice            string       `json:"preferDevice,omitempty"`
	DesktopPresenceInAuto   *bool        `json:"desktopPresenceInAuto,omitempty"`
	DesktopIdleThresholdSec int          `json:"desktopIdleThresholdSec,omitempty"`
	SuppressDuringMicUse    *bool        `json:"suppressDuringMicUse,omitempty"`
	DuckOtherAudio          *bool        `json:"duckOtherAudio,omitempty"`
	DuckLevel               *float64     `json:"duckLevel,omitempty"`
}

type SummarizeConfig struct {
	MaxDirectChars int    `json:"maxDirectChars"`
	MaxSpokenChars int    `json:"maxSpokenChars"`
	Command        string `json:"command,omitempty"`
	URL            string `json:"url,omitempty"`
	Model          string `json:"model,omitempty"`
	APIKey         string `json:"apiKey,omitempty"`
	Prompt         string `json:"prompt,omitempty"`
	TimeoutMs      int    `json:"timeoutMs,omitempty"`
}

type RexVoiceConfig struct {
	Host       string          `json:"host"`
	Port       int             `json:"port"`
	SocketPath string          `json:"socketPath"`
	DataDir    string          `json:"dataDir"`
	Mode       VoiceMode       `json:"mode"`
	TTS        TtsConfig       `json:"tts"`
	STT        SttConfig       `json:"stt"`
	Ntfy       NtfyConfig      `json:"ntfy"`
	Audio      AudioConfig     `json:"audio"`
	Summarize  SummarizeConfig `json:"summarize"`
}

type AudioConfigPatch struct {
	CatchupOnRexReconnect   *bool         `json:"catchupOnRexReconnect,omitempty"`
	AnnounceSource          *string       `json:"announceSource,omitempty"`
	SubagentMode            *SubagentMode `json:"subagentMode,omitempty"`
	SubagentCue             *CueName      `json:"subagentCue,omitempty"`
	MaxClips                *int          `json:"maxClips,omitempty"`
	PreferDevice            *string       `json:"preferDevice,omitempty"`
	DesktopPresenceInAuto   *bool         `json:"desktopPresenceInAuto,omitempty"`
	DesktopIdleThresholdSec *int          `json:"desktopIdleThresholdSec,omitempty"`
	SuppressDuringMicUse    *bool         `json:"suppressDuringMicUse,omitempty"`
	DuckOtherAudio          *bool         `json:"duckOtherAudio,omitempty"`
	DuckLevel               *float64      `json:"duckLevel,omitempty"`
}

type TtsConfigPatch struct {
	Backend       *string           `json:"backend,omitempty"`
	IdleTimeoutMs *int              `json:"idleTimeoutMs,omitempty"`
	DefaultVoice  *string           `json:"defaultVoice,omitempty"`
	AgentVoices   map[string]string `json:"agentVoices,omitempty"`
	HTTPURL       *string           `json:"httpUrl,omitempty"`
	HTTPModel     *string           `json:"httpModel,omitempty"`
	SayVoice      *string           `json:"sayVoice,omitempty"`
}

type SttConfigPatch struct {
	Backend       *string `json:"backend,omitempty"`
	IdleTimeoutMs *int    `json:"idleTimeoutMs,omitempty"`
	HTTPURL       *string `json:"httpUrl,omitempty"`
	HTTPAPIKey    *string `json:"httpApiKey,omitempty"`
	HTTPModel     *string `json:"httpModel,omitempty"`
	LocalBin      *string `json:"localBin,omitempty"`
	LocalModel    *string `json:"localModel,omitempty"`
	LocalPort     *int    `json:"localPort,omitempty"`
	Language      *string `json:"language,omitempty"`
}

type SummarizeConfigPatch struct {
	URL            *string `json:"url,omitempty"`
	Model          *string `json:"model,omitempty"`
	APIKey         *string `json:"apiKey,omitempty"`
	Prompt         *string `json:"prompt,omitempty"`
	Command        *string `json:"command,omitempty"`
	TimeoutMs      *int    `json:"timeoutMs,omitempty"`
	MaxDirectChars *int    `json:"maxDirectChars,omitempty"`
	MaxSpokenChars *int    `json:"maxSpokenChars,omitempty"`
}

type NtfyConfigPatch struct {
	Enabled     *bool   `json:"enabled,omitempty"`
	ServerURL   *string `json:"serverUrl,omitempty"`
	Topic       *string `json:"topic,omitempty"`
	Token       *string `json:"token,omitempty"`
	ClipBaseURL *string `json:"clipBaseUrl,omitempty"`
	Priority    *string `json:"priority,omitempty"`
}

type ConfigUpdatePatch struct {
	Mode      *VoiceMode            `json:"mode,omitempty"`
	Audio     *AudioConfigPatch     `json:"audio,omitempty"`
	TTS       *TtsConfigPatch       `json:"tts,omitempty"`
	STT       *SttConfigPatch       `json:"stt,omitempty"`
	Summarize *SummarizeConfigPatch `json:"summarize,omitempty"`
	Ntfy      *NtfyConfigPatch      `json:"ntfy,omitempty"`
}

type AudioDeviceInfo struct {
	ID        int    `json:"id"`
	Name      string `json:"name"`
	IsDefault bool   `json:"isDefault"`
}

type DiscoveredModelInfo struct {
	ID      string   `json:"id"`
	Name    string   `json:"name,omitempty"`
	Aliases []string `json:"aliases,omitempty"`
	OwnedBy string   `json:"ownedBy,omitempty"`
	Peer    string   `json:"peer,omitempty"`
	Status  string   `json:"status,omitempty"`
}

type SynthesizeOptions struct {
	Voice      string
	OutputPath string
}

type SynthesizeResult struct {
	AudioPath  string
	DurationMs int
	MimeType   string
	Backend    TtsBackendName
}

type TtsAdapter interface {
	Name() TtsBackendName
	IsAvailable(ctx context.Context) bool
	Synthesize(ctx context.Context, text string, opts SynthesizeOptions) (SynthesizeResult, error)
	Status() TtsWorkerStatus
	Unload(ctx context.Context) error
}

type TranscribeOptions struct {
	MimeType      string `json:"mimeType,omitempty"`
	Filename      string `json:"filename,omitempty"`
	Language      string `json:"language,omitempty"`
	Prompt        string `json:"prompt,omitempty"`
	ReplyToClipID string `json:"replyToClipId,omitempty"`
	BlockID       string `json:"blockId,omitempty"`
	SessionID     string `json:"sessionId,omitempty"`
}

type TranscribeResult struct {
	Text             string         `json:"text"`
	Language         string         `json:"language,omitempty"`
	DurationMs       *int           `json:"durationMs,omitempty"`
	Backend          SttBackendName `json:"backend"`
	RepliedToBlockID string         `json:"repliedToBlockId,omitempty"`
}

type SttAdapter interface {
	Name() SttBackendName
	IsAvailable(ctx context.Context) bool
	Transcribe(ctx context.Context, audio []byte, opts TranscribeOptions) (TranscribeResult, error)
	Status() SttWorkerStatus
	Unload(ctx context.Context) error
}

type AudioPlayOptions struct {
	Device    string
	DuckLevel *float64
}

type AudioPlayerAdapter interface {
	Play(ctx context.Context, audioPath string, opts AudioPlayOptions) error
	Stop()
	IsPlaying() bool
}

type RexProbeAdapter interface {
	GetSpeakerStatus(ctx context.Context) (RexSpeakerStatus, error)
}

type DesktopPresenceOptions struct {
	IdleThresholdSec     int
	SuppressDuringMicUse *bool
}

type DesktopPresenceAdapter interface {
	GetStatus(ctx context.Context, opts *DesktopPresenceOptions) (DesktopPresenceStatus, error)
}

type NtfyAction struct {
	Action  string            `json:"action"`
	Label   string            `json:"label"`
	URL     string            `json:"url"`
	Method  string            `json:"method,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Body    *string           `json:"body,omitempty"`
	Clear   *bool             `json:"clear,omitempty"`
}

type NotifyOptions struct {
	ClickURL string
	Actions  []NtfyAction
	Title    string
	Tags     string
	Priority string
}

type NotifyResult struct {
	Sent       bool
	StatusCode int
	Error      string
}

type NotifierAdapter interface {
	Name() string
	IsConfigured() bool
	Notify(ctx context.Context, clip ClipRecord, opts NotifyOptions) NotifyResult
}

type CueRequest struct {
	Cue       CueName `json:"cue"`
	BlockID   string  `json:"blockId,omitempty"`
	Cwd       string  `json:"cwd,omitempty"`
	ForcePlay bool    `json:"forcePlay,omitempty"`
}

type CueResponse struct {
	OK     bool      `json:"ok"`
	Cue    CueName   `json:"cue"`
	Played bool      `json:"played"`
	Sink   AudioSink `json:"sink"`
	Reason string    `json:"reason,omitempty"`
}

type BriefingRequest struct {
	Status     ClipStatus `json:"status,omitempty"`
	Agent      string     `json:"agent,omitempty"`
	Project    string     `json:"project,omitempty"`
	SinceISO   string     `json:"sinceIso,omitempty"`
	Limit      int        `json:"limit,omitempty"`
	MarkHeard  *bool      `json:"markHeard,omitempty"`
	Voice      string     `json:"voice,omitempty"`
	Autoplay   *bool      `json:"autoplay,omitempty"`
	ForceSpeak *bool      `json:"forceSpeak,omitempty"`
}

type BriefingResponse struct {
	OK              bool        `json:"ok"`
	Clip            *ClipRecord `json:"clip,omitempty"`
	AudioURL        string      `json:"audioUrl,omitempty"`
	IncludedClipIDs []string    `json:"includedClipIds"`
	MarkedHeard     int         `json:"markedHeard"`
	Reason          string      `json:"reason,omitempty"`
}

type ReadRequest struct {
	Text       string          `json:"text,omitempty"`
	FilePath   string          `json:"filePath,omitempty"`
	Title      string          `json:"title,omitempty"`
	Mode       string          `json:"mode,omitempty"`
	Voice      string          `json:"voice,omitempty"`
	Agent      string          `json:"agent,omitempty"`
	Segments   []SpeechSegment `json:"segments,omitempty"`
	Autoplay   *bool           `json:"autoplay,omitempty"`
	ForceSpeak bool            `json:"forceSpeak,omitempty"`
	Priority   SpeakPriority   `json:"priority,omitempty"`
	SessionID  string          `json:"sessionId,omitempty"`
	BlockID    string          `json:"blockId,omitempty"`
	Cwd        string          `json:"cwd,omitempty"`
}

type ReadResponse struct {
	OK         bool       `json:"ok"`
	Clip       ClipRecord `json:"clip"`
	AudioURL   string     `json:"audioUrl"`
	ChunkCount int        `json:"chunkCount"`
}

type PromptStatus string

const (
	PromptPending   PromptStatus = "pending"
	PromptAnswered  PromptStatus = "answered"
	PromptTimedOut  PromptStatus = "timed_out"
	PromptCancelled PromptStatus = "cancelled"
)

func IsValidPromptStatus(v string) bool {
	switch PromptStatus(v) {
	case PromptPending, PromptAnswered, PromptTimedOut, PromptCancelled:
		return true
	default:
		return false
	}
}

type PromptRecord struct {
	ID         string       `json:"id"`
	CreatedAt  string       `json:"createdAt"`
	ExpiresAt  string       `json:"expiresAt"`
	Question   string       `json:"question"`
	Choices    []string     `json:"choices,omitempty"`
	Agent      string       `json:"agent"`
	SessionID  string       `json:"sessionId,omitempty"`
	BlockID    string       `json:"blockId,omitempty"`
	Cwd        string       `json:"cwd,omitempty"`
	ClipID     string       `json:"clipId,omitempty"`
	Status     PromptStatus `json:"status"`
	Answer     string       `json:"answer,omitempty"`
	AnsweredBy string       `json:"answeredBy,omitempty"`
	AnsweredAt string       `json:"answeredAt,omitempty"`
}

type AskRequest struct {
	Question   string   `json:"question"`
	Choices    []string `json:"choices,omitempty"`
	TimeoutMs  int      `json:"timeoutMs,omitempty"`
	Wait       bool     `json:"wait,omitempty"`
	Agent      string   `json:"agent,omitempty"`
	Voice      string   `json:"voice,omitempty"`
	SessionID  string   `json:"sessionId,omitempty"`
	BlockID    string   `json:"blockId,omitempty"`
	Cwd        string   `json:"cwd,omitempty"`
	ForceSpeak bool     `json:"forceSpeak,omitempty"`
}

type AskResponse struct {
	OK       bool         `json:"ok"`
	Prompt   PromptRecord `json:"prompt"`
	Clip     *ClipRecord  `json:"clip,omitempty"`
	AudioURL string       `json:"audioUrl,omitempty"`
}

type PresenceSnapshot struct {
	RexSpeaker      RexSpeakerStatus      `json:"rexSpeaker"`
	DesktopPresence DesktopPresenceStatus `json:"desktopPresence"`
	ActiveRoute     ActiveRouteTarget     `json:"activeRoute"`
	Mode            VoiceMode             `json:"mode"`
	Muted           bool                  `json:"muted"`
}

type VoiceEventType string

const (
	EventSnapshot        VoiceEventType = "snapshot"
	EventClipCreated     VoiceEventType = "clip.created"
	EventClipPlaying     VoiceEventType = "clip.playing"
	EventClipFinished    VoiceEventType = "clip.finished"
	EventClipUpdated     VoiceEventType = "clip.updated"
	EventQueueChanged    VoiceEventType = "queue.changed"
	EventRouteChanged    VoiceEventType = "route.changed"
	EventPresenceChanged VoiceEventType = "presence.changed"
	EventPromptCreated   VoiceEventType = "prompt.created"
	EventPromptResolved  VoiceEventType = "prompt.resolved"
	EventCuePlayed       VoiceEventType = "cue.played"
)

type VoiceEvent struct {
	Type      VoiceEventType `json:"type"`
	Timestamp string         `json:"timestamp"`
	Data      map[string]any `json:"data"`
}

func BoolPtr(v bool) *bool          { return &v }
func IntPtr(v int) *int             { return &v }
func Float64Ptr(v float64) *float64 { return &v }
func StrPtr(v string) *string       { return &v }
