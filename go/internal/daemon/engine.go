package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/config"
	"github.com/enkelm/rex-voice/internal/store"
	"github.com/enkelm/rex-voice/internal/types"
)

type EngineDeps struct {
	Config                types.RexVoiceConfig
	ConfigPtr             *types.RexVoiceConfig
	ConfigPath            string
	Store                 *store.ClipStore
	TTS                   types.TtsAdapter
	STT                   types.SttAdapter
	Player                types.AudioPlayerAdapter
	RexProbe              types.RexProbeAdapter
	PresenceProbe         types.DesktopPresenceAdapter
	Notifier              types.NotifierAdapter
	ReconnectPollInterval time.Duration
	Hostname              string
}

type queueItem struct {
	clipID             string
	source             types.SpeakSource
	forceSpeak         bool
	priority           types.SpeakPriority
	replaceKey         string
	expiresAt          time.Time
	replay             bool
	suppressAutoNotify bool
}

type recentMcpSpeak struct {
	clipID string
	at     time.Time
}

type Engine struct {
	ConfigPath string
	Store      *store.ClipStore

	tts           types.TtsAdapter
	stt           types.SttAdapter
	player        types.AudioPlayerAdapter
	rexProbe      types.RexProbeAdapter
	presenceProbe types.DesktopPresenceAdapter
	notifier      types.NotifierAdapter
	prompts       *PromptStore
	hostLabel     string
	startedAt     time.Time

	mu                 sync.Mutex
	cfg                *types.RexVoiceConfig
	mode               types.VoiceMode
	muted              bool
	paneModes          map[string]types.VoiceMode
	queue              []queueItem
	playingClipID      string
	playingPriority    types.SpeakPriority
	playingSink        types.AudioSink
	currentCancel      context.CancelFunc
	draining           bool
	isShutdown         bool
	inFlightTurns      map[string]bool
	lastMcpByBlock     map[string]recentMcpSpeak
	lastAnnouncedKey   string
	lastRexStreaming   *bool
	lastPresenceSig    string
	lastActiveRoute    types.ActiveRouteTarget
	eventListeners     map[int]func(types.VoiceEvent)
	nextListenerID     int
	idleWaiters       []chan struct{}
	stopReconnectCh   chan struct{}
	reconnectStopOnce sync.Once
	bgWG              sync.WaitGroup
}

func NewEngine(deps EngineDeps) *Engine {
	host := deps.Hostname
	if host == "" {
		host, _ = os.Hostname()
	}
	pollInterval := deps.ReconnectPollInterval
	if pollInterval <= 0 {
		pollInterval = 3 * time.Second
	}

	cfgPtr := deps.ConfigPtr
	if cfgPtr == nil {
		cp := deps.Config
		cfgPtr = &cp
	}

	e := &Engine{
		ConfigPath:      deps.ConfigPath,
		Store:           deps.Store,
		tts:             deps.TTS,
		stt:             deps.STT,
		player:          deps.Player,
		rexProbe:        deps.RexProbe,
		presenceProbe:   deps.PresenceProbe,
		notifier:        deps.Notifier,
		hostLabel:       host,
		startedAt:       time.Now(),
		cfg:             cfgPtr,
		mode:            cfgPtr.Mode,
		paneModes:       make(map[string]types.VoiceMode),
		inFlightTurns:   make(map[string]bool),
		lastMcpByBlock:  make(map[string]recentMcpSpeak),
		eventListeners:  make(map[int]func(types.VoiceEvent)),
		stopReconnectCh: make(chan struct{}),
	}

	e.prompts = NewPromptStore(func(prompt types.PromptRecord, kind string) {
		if kind == "created" {
			e.EmitEvent(types.EventPromptCreated, map[string]any{"prompt": prompt})
		} else if kind == "resolved" {
			e.EmitEvent(types.EventPromptResolved, map[string]any{"prompt": prompt})
		}
	})

	e.bgWG.Add(1)
	go func() {
		defer e.bgWG.Done()
		e.reconnectLoop(pollInterval)
	}()
	return e
}

func (e *Engine) ConfigSnapshot() types.RexVoiceConfig {
	e.mu.Lock()
	defer e.mu.Unlock()
	cp := *e.cfg
	voices := make(map[string]string, len(e.cfg.TTS.AgentVoices))
	for k, v := range e.cfg.TTS.AgentVoices {
		voices[k] = v
	}
	cp.TTS.AgentVoices = voices
	return cp
}

func (e *Engine) ConfigRef() *types.RexVoiceConfig {
	return e.cfg
}

func (e *Engine) OnEvent(fn func(types.VoiceEvent)) func() {
	e.mu.Lock()
	id := e.nextListenerID
	e.nextListenerID++
	e.eventListeners[id] = fn
	e.mu.Unlock()
	return func() {
		e.mu.Lock()
		delete(e.eventListeners, id)
		e.mu.Unlock()
	}
}

func (e *Engine) EmitEvent(eventType types.VoiceEventType, data map[string]any) {
	e.mu.Lock()
	if len(e.eventListeners) == 0 {
		e.mu.Unlock()
		return
	}
	listeners := make([]func(types.VoiceEvent), 0, len(e.eventListeners))
	for _, fn := range e.eventListeners {
		listeners = append(listeners, fn)
	}
	e.mu.Unlock()

	ev := types.VoiceEvent{
		Type:      eventType,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Data:      data,
	}
	for _, fn := range listeners {
		func() {
			defer func() { _ = recover() }()
			fn(ev)
		}()
	}
}

func (e *Engine) emitQueueChanged() {
	e.mu.Lock()
	qlen := len(e.queue)
	playing := e.playingClipID
	e.mu.Unlock()
	data := map[string]any{"queueLength": qlen}
	if playing != "" {
		data["playingClipId"] = playing
	}
	e.EmitEvent(types.EventQueueChanged, data)
}

func (e *Engine) emitRouteChanged(route types.ActiveRouteTarget) {
	e.mu.Lock()
	e.lastActiveRoute = route
	mode := e.mode
	muted := e.muted
	e.mu.Unlock()
	e.EmitEvent(types.EventRouteChanged, map[string]any{
		"activeRoute": route,
		"mode":        mode,
		"muted":       muted,
	})
}

func (e *Engine) updateClip(id string, patch store.ClipPatch, emit bool) *types.ClipRecord {
	updated, err := e.Store.Update(id, patch)
	if err != nil || updated == nil {
		return nil
	}
	if emit {
		e.EmitEvent(types.EventClipUpdated, map[string]any{"clip": *updated})
	}
	return updated
}

func (e *Engine) AudioURLFor(clipID string) string {
	e.mu.Lock()
	host := e.cfg.Host
	port := e.cfg.Port
	e.mu.Unlock()
	return fmt.Sprintf("http://%s:%d/clips/%s/audio", host, port, clipID)
}

func makeClipID() string {
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return strconv.FormatInt(time.Now().UnixMilli(), 36) + "-" + hex.EncodeToString(b)
}

func (e *Engine) safeGetSpeakerStatus(ctx context.Context) types.RexSpeakerStatus {
	if e.rexProbe == nil {
		return types.RexSpeakerStatus{}
	}
	st, err := e.rexProbe.GetSpeakerStatus(ctx)
	if err != nil {
		return types.RexSpeakerStatus{}
	}
	return st
}

func (e *Engine) safeGetDesktopPresence(ctx context.Context) types.DesktopPresenceStatus {
	if e.presenceProbe == nil {
		return audio.UnsupportedPresence
	}
	e.mu.Lock()
	opts := &types.DesktopPresenceOptions{
		IdleThresholdSec:     e.cfg.Audio.DesktopIdleThresholdSec,
		SuppressDuringMicUse: e.cfg.Audio.SuppressDuringMicUse,
	}
	e.mu.Unlock()
	st, err := e.presenceProbe.GetStatus(ctx, opts)
	if err != nil {
		return audio.UnsupportedPresence
	}
	return st
}

func (e *Engine) isDesktopActiveForAutoLocked(desktop types.DesktopPresenceStatus) bool {
	allow := e.cfg.Audio.DesktopPresenceInAuto == nil || *e.cfg.Audio.DesktopPresenceInAuto
	return allow && desktop.Available && desktop.Active
}

func (e *Engine) computeActiveRouteLocked(rex types.RexSpeakerStatus, desktop types.DesktopPresenceStatus) types.ActiveRouteTarget {
	if e.muted || e.mode == types.ModeOff {
		return types.RouteSilent
	}
	if rex.Streaming {
		return types.RouteRexSpeaker
	}
	if e.mode == types.ModeOn {
		return types.RouteLocal
	}
	if e.isDesktopActiveForAutoLocked(desktop) {
		return types.RouteLocal
	}
	if e.notifier != nil && e.notifier.IsConfigured() {
		return types.RouteNtfy
	}
	return types.RouteSilent
}

func (e *Engine) checkPresenceAndRouteChange(rex types.RexSpeakerStatus, desktop types.DesktopPresenceStatus, route types.ActiveRouteTarget) {
	micStr := ""
	if desktop.MicInUse != nil {
		micStr = strconv.FormatBool(*desktop.MicInUse)
	}
	sig := fmt.Sprintf("%v:%v:%v:%s:%s", rex.Streaming, desktop.Available, desktop.Active, desktop.Reason, micStr)

	e.mu.Lock()
	presenceChanged := e.lastPresenceSig != "" && e.lastPresenceSig != sig
	e.lastPresenceSig = sig
	routeChanged := e.lastActiveRoute != "" && e.lastActiveRoute != route
	e.lastActiveRoute = route
	mode := e.mode
	muted := e.muted
	e.mu.Unlock()

	if presenceChanged {
		e.EmitEvent(types.EventPresenceChanged, map[string]any{
			"rexSpeaker":      rex,
			"desktopPresence": desktop,
			"activeRoute":     route,
		})
	}
	if routeChanged {
		e.EmitEvent(types.EventRouteChanged, map[string]any{
			"activeRoute": route,
			"mode":        mode,
			"muted":       muted,
		})
	}
}

func (e *Engine) resolveEffectiveModeLocked(blockID, cwd string) types.VoiceMode {
	if blockID != "" {
		if m, ok := e.paneModes[blockID]; ok {
			return m
		}
	}
	if cwd != "" {
		if proj := config.LoadProjectConfig(cwd); proj.Mode != "" {
			return proj.Mode
		}
	}
	return e.mode
}

func (e *Engine) Presence(ctx context.Context) types.PresenceSnapshot {
	rex := e.safeGetSpeakerStatus(ctx)
	desktop := e.safeGetDesktopPresence(ctx)
	e.mu.Lock()
	route := e.computeActiveRouteLocked(rex, desktop)
	mode := e.mode
	muted := e.muted
	e.mu.Unlock()
	e.checkPresenceAndRouteChange(rex, desktop, route)
	return types.PresenceSnapshot{
		RexSpeaker:      rex,
		DesktopPresence: desktop,
		ActiveRoute:     route,
		Mode:            mode,
		Muted:           muted,
	}
}

func (e *Engine) buildSkippedClip(req types.SpeakRequest, source types.SpeakSource, text string) types.ClipRecord {
	agent := strings.TrimSpace(req.Agent)
	if agent == "" {
		agent = "agent"
	}
	kind := req.Kind
	if kind == "" {
		kind = types.KindSpeech
	}
	priority := req.Priority
	if priority == "" {
		priority = types.PriorityNormal
	}
	return types.ClipRecord{
		ID:         "",
		CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Agent:      agent,
		SessionID:  req.SessionID,
		BlockID:    req.BlockID,
		Cwd:        req.Cwd,
		Host:       e.hostLabel,
		Text:       strings.TrimSpace(text),
		RawText:    req.RawText,
		MimeType:   "audio/wav",
		Status:     types.StatusPlayed,
		Sink:       types.SinkNone,
		TurnKey:    req.TurnKey,
		Source:     source,
		Kind:       kind,
		Title:      strings.TrimSpace(req.Title),
		ReplaceKey: strings.TrimSpace(req.ReplaceKey),
		Priority:   priority,
	}
}

func (e *Engine) Speak(ctx context.Context, req types.SpeakRequest) (types.SpeakResponse, error) {
	return e.speakInternal(ctx, req, false)
}

func (e *Engine) speakInternal(ctx context.Context, req types.SpeakRequest, suppressAutoNotify bool) (types.SpeakResponse, error) {
	source := req.Source
	if source == "" {
		source = types.SourceHTTP
	}
	agent := strings.TrimSpace(req.Agent)
	if agent == "" {
		agent = "agent"
	}
	priority := req.Priority
	if priority == "" {
		priority = types.PriorityNormal
	}
	segments := NormalizeSpeechSegments(req.Segments)
	text := strings.TrimSpace(req.Text)
	if text == "" && len(segments) > 0 {
		parts := make([]string, len(segments))
		for i, s := range segments {
			parts[i] = s.Text
		}
		text = strings.Join(parts, " ")
	}
	projCfg := config.LoadProjectConfig(req.Cwd)
	persistRaw := projCfg.PersistRawText == nil || *projCfg.PersistRawText
	skippedClip := func(t string) types.ClipRecord {
		c := e.buildSkippedClip(req, source, t)
		if !persistRaw {
			c.RawText = ""
		}
		return c
	}

	if text == "" && len(segments) == 0 {
		return types.SpeakResponse{
			Clip:    skippedClip(text),
			Skipped: true,
			Reason:  "empty-text",
		}, nil
	}

	// 1. Deduplication for Stop hooks.
	if source == types.SourceHook {
		if req.TurnKey != "" {
			e.mu.Lock()
			inFlight := e.inFlightTurns[req.TurnKey]
			e.mu.Unlock()
			if e.Store.HasTurnSpoken(req.TurnKey) || inFlight {
				existingID := e.Store.GetTurnClipID(req.TurnKey)
				var clip types.ClipRecord
				if existingID != "" {
					if c := e.Store.Get(existingID); c != nil {
						clip = *c
					}
				}
				if clip.ID == "" {
					clip = skippedClip(text)
				}
				audioURL := ""
				if clip.ID != "" {
					audioURL = e.AudioURLFor(clip.ID)
				}
				return types.SpeakResponse{
					Clip:     clip,
					AudioURL: audioURL,
					Deduped:  true,
					Skipped:  true,
					Reason:   "turn-already-spoken",
				}, nil
			}
		}

		if req.BlockID != "" {
			e.mu.Lock()
			rec, ok := e.lastMcpByBlock[req.BlockID]
			e.mu.Unlock()
			if ok && time.Since(rec.at) < 30*time.Second {
				clip := skippedClip(text)
				if c := e.Store.Get(rec.clipID); c != nil {
					clip = *c
				}
				audioURL := ""
				if clip.ID != "" {
					audioURL = e.AudioURLFor(clip.ID)
				}
				return types.SpeakResponse{
					Clip:     clip,
					AudioURL: audioURL,
					Deduped:  true,
					Skipped:  true,
					Reason:   "recent-mcp-reply",
				}, nil
			}
		}

		// 2. Policy check for Stop hooks.
		e.mu.Lock()
		effectiveMode := e.resolveEffectiveModeLocked(req.BlockID, req.Cwd)
		e.mu.Unlock()

		if effectiveMode == types.ModeOff && !req.ForceSpeak && priority != types.PriorityUrgent {
			return types.SpeakResponse{
				Clip:    skippedClip(text),
				Skipped: true,
				Reason:  "mode-off",
			}, nil
		}
		if effectiveMode == types.ModeAuto && !req.ForceSpeak && priority != types.PriorityUrgent {
			rex := e.safeGetSpeakerStatus(ctx)
			desktop := e.safeGetDesktopPresence(ctx)
			e.mu.Lock()
			streaming := rex.Streaming
			e.lastRexStreaming = &streaming
			route := e.computeActiveRouteLocked(rex, desktop)
			desktopLocal := e.isDesktopActiveForAutoLocked(desktop)
			e.mu.Unlock()
			e.checkPresenceAndRouteChange(rex, desktop, route)
			if !rex.Streaming && !desktopLocal && (e.notifier == nil || !e.notifier.IsConfigured()) {
				return types.SpeakResponse{
					Clip:    skippedClip(text),
					Skipped: true,
					Reason:  "rex-speaker-not-streaming",
				}, nil
			}
		}
	}

	// 2b. Optional daemon-side condensing.
	effectiveCondense := req.Condense
	if effectiveCondense == "" {
		effectiveCondense = projCfg.Condense
	}
	effectiveStyle := req.Style
	if effectiveStyle == "" {
		effectiveStyle = projCfg.Style
	}
	rawText := req.RawText
	if len(segments) == 0 && (effectiveCondense == types.CondenseAlways || effectiveCondense == types.CondenseAuto) {
		e.mu.Lock()
		sumCfg := config.MergeSummarizeConfig(e.cfg.Summarize, projCfg)
		e.mu.Unlock()
		condensed := strings.TrimSpace(condense.CondenseForSpeech(ctx, text, sumCfg, condense.Options{
			Mode:  effectiveCondense,
			Style: effectiveStyle,
		}))
		if condensed != "" {
			if rawText == "" && condensed != text {
				rawText = text
			}
			text = condensed
		}
	}
	if !persistRaw {
		rawText = ""
	}

	// 3. Synthesize into persistent archive.
	id := makeClipID()
	e.mu.Lock()
	voice := config.ResolveVoice(req.Voice, agent, projCfg, e.cfg.TTS)
	maxClips := e.cfg.Audio.MaxClips
	e.mu.Unlock()

	effectiveCue := req.Cue
	if effectiveCue == "" {
		effectiveCue = projCfg.Cue
	}

	outputPath := e.Store.ClipAudioPath(id, "wav")
	kind := req.Kind
	if kind == "" {
		kind = types.KindSpeech
	}
	title := strings.TrimSpace(req.Title)
	replaceKey := strings.TrimSpace(req.ReplaceKey)

	if req.TurnKey != "" {
		e.mu.Lock()
		e.inFlightTurns[req.TurnKey] = true
		e.mu.Unlock()
		defer func() {
			e.mu.Lock()
			delete(e.inFlightTurns, req.TurnKey)
			e.mu.Unlock()
		}()
	}

	synthRes, err := e.synthesizeClipAudio(ctx, id, text, agent, req.Cwd, source, kind, voice, effectiveCue, segments, projCfg.Pronunciations, outputPath)
	if err != nil {
		failed := types.ClipRecord{
			ID:         id,
			CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Agent:      agent,
			SessionID:  req.SessionID,
			BlockID:    req.BlockID,
			Cwd:        req.Cwd,
			Host:       e.hostLabel,
			Voice:      voice,
			Text:       text,
			RawText:    rawText,
			MimeType:   "audio/wav",
			Status:     types.StatusFailed,
			Sink:       types.SinkNone,
			TurnKey:    req.TurnKey,
			Source:     source,
			Kind:       kind,
			Title:      title,
			ReplaceKey: replaceKey,
			Priority:   priority,
			Error:      err.Error(),
		}
		saved, _ := e.Store.Add(failed)
		e.EmitEvent(types.EventClipCreated, map[string]any{"clip": saved})
		return types.SpeakResponse{}, err
	}

	autoplay := req.Autoplay == nil || *req.Autoplay
	status := types.StatusQueued
	sink := types.AudioSink("")
	if !autoplay {
		status = types.StatusPlayed
		sink = types.SinkNone
	}
	dur := synthRes.DurationMs
	mime := synthRes.MimeType
	if mime == "" {
		mime = "audio/wav"
	}

	clip := types.ClipRecord{
		ID:         id,
		CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Agent:      agent,
		SessionID:  req.SessionID,
		BlockID:    req.BlockID,
		Cwd:        req.Cwd,
		Host:       e.hostLabel,
		Voice:      voice,
		Backend:    synthRes.Backend,
		Text:       text,
		RawText:    rawText,
		DurationMs: &dur,
		AudioPath:  synthRes.AudioPath,
		MimeType:   mime,
		Status:     status,
		Sink:       sink,
		TurnKey:    req.TurnKey,
		Source:     source,
		Kind:       kind,
		Title:      title,
		ReplaceKey: replaceKey,
		Priority:   priority,
	}

	saved, err := e.Store.Add(clip)
	if err != nil {
		return types.SpeakResponse{}, err
	}
	e.EmitEvent(types.EventClipCreated, map[string]any{"clip": saved})

	if req.TurnKey != "" {
		e.Store.MarkTurnSpoken(req.TurnKey, saved.ID)
	}
	if source == types.SourceMCP && req.BlockID != "" {
		e.mu.Lock()
		e.lastMcpByBlock[req.BlockID] = recentMcpSpeak{clipID: saved.ID, at: time.Now()}
		e.mu.Unlock()
	}
	e.Store.Prune(maxClips)

	audioURL := e.AudioURLFor(saved.ID)
	if !autoplay {
		return types.SpeakResponse{Clip: saved, AudioURL: audioURL}, nil
	}

	var expiresAt time.Time
	if req.TTLMs > 0 {
		expiresAt = time.Now().Add(time.Duration(req.TTLMs) * time.Millisecond)
	}
	e.enqueueItem(queueItem{
		clipID:             saved.ID,
		source:             source,
		forceSpeak:         req.ForceSpeak,
		priority:           priority,
		replaceKey:         replaceKey,
		expiresAt:          expiresAt,
		suppressAutoNotify: suppressAutoNotify,
	})
	e.kickDrain()
	return types.SpeakResponse{Clip: saved, AudioURL: audioURL}, nil
}

func (e *Engine) synthesizeClipAudio(
	ctx context.Context,
	id, text, agent, cwd string,
	source types.SpeakSource,
	kind types.ClipKind,
	voice string,
	cue types.CueName,
	segments []types.SpeechSegment,
	pronunciations map[string]string,
	outputPath string,
) (types.SynthesizeResult, error) {
	var tempFiles []string
	defer func() {
		for _, p := range tempFiles {
			_ = os.Remove(p)
		}
	}()

	e.mu.Lock()
	dataDir := e.cfg.DataDir
	e.mu.Unlock()

	if len(segments) > 0 {
		var concatItems []audio.WavConcatItem
		var firstSegPath string
		firstMime := "audio/wav"
		lastBackend := e.tts.Name()
		totalDur := 0

		for i, seg := range segments {
			segCue := seg.Cue
			if segCue == "" && i == 0 {
				segCue = cue
			}
			if types.IsValidCueName(string(segCue)) {
				if cuePath, err := audio.ResolveCueAudioPath(segCue, dataDir); err == nil {
					concatItems = append(concatItems, audio.WavConcatItem{Path: cuePath, PauseAfterMs: 120})
				}
			}

			segPath := e.Store.ClipAudioPath(fmt.Sprintf("%s-seg-%d", id, i), "wav")
			tempFiles = append(tempFiles, segPath)
			segVoice := seg.Voice
			if segVoice == "" {
				segVoice = voice
			}
			segText := config.ApplyPronunciations(seg.Text, pronunciations)
			res, err := e.tts.Synthesize(ctx, segText, types.SynthesizeOptions{Voice: segVoice, OutputPath: segPath})
			if err != nil {
				return types.SynthesizeResult{}, err
			}
			if firstSegPath == "" {
				firstSegPath = res.AudioPath
				if res.MimeType != "" {
					firstMime = res.MimeType
				}
			}
			lastBackend = res.Backend
			totalDur += res.DurationMs

			pauseMs := 0
			if seg.PauseMs != nil {
				pauseMs = *seg.PauseMs
			} else if i < len(segments)-1 {
				pauseMs = 180
			}
			concatItems = append(concatItems, audio.WavConcatItem{Path: res.AudioPath, PauseAfterMs: pauseMs})
		}

		if merged, err := audio.ConcatWavFiles(concatItems, outputPath); err == nil {
			return types.SynthesizeResult{
				AudioPath:  merged.AudioPath,
				DurationMs: merged.DurationMs,
				MimeType:   merged.MimeType,
				Backend:    lastBackend,
			}, nil
		}
		if firstSegPath != "" {
			_ = copyFile(firstSegPath, outputPath)
		}
		return types.SynthesizeResult{
			AudioPath:  outputPath,
			DurationMs: totalDur,
			MimeType:   firstMime,
			Backend:    lastBackend,
		}, nil
	}

	skipPrefix := kind == types.KindBriefing || kind == types.KindRead || kind == types.KindPrompt
	synthText := text
	if !skipPrefix {
		synthText = e.formatSpeechWithSource(agent, cwd, text, source)
	}
	synthText = config.ApplyPronunciations(synthText, pronunciations)

	if types.IsValidCueName(string(cue)) {
		speechTmp := e.Store.ClipAudioPath(id+"-speech", "wav")
		tempFiles = append(tempFiles, speechTmp)
		res, err := e.tts.Synthesize(ctx, synthText, types.SynthesizeOptions{Voice: voice, OutputPath: speechTmp})
		if err != nil {
			return types.SynthesizeResult{}, err
		}
		if cuePath, err := audio.ResolveCueAudioPath(cue, dataDir); err == nil {
			if merged, err := audio.ConcatWavFiles([]audio.WavConcatItem{
				{Path: cuePath, PauseAfterMs: 120},
				{Path: res.AudioPath},
			}, outputPath); err == nil {
				return types.SynthesizeResult{
					AudioPath:  merged.AudioPath,
					DurationMs: merged.DurationMs,
					MimeType:   merged.MimeType,
					Backend:    res.Backend,
				}, nil
			}
		}
		_ = copyFile(res.AudioPath, outputPath)
		mime := res.MimeType
		if mime == "" {
			mime = "audio/wav"
		}
		return types.SynthesizeResult{
			AudioPath:  outputPath,
			DurationMs: res.DurationMs,
			MimeType:   mime,
			Backend:    res.Backend,
		}, nil
	}

	return e.tts.Synthesize(ctx, synthText, types.SynthesizeOptions{Voice: voice, OutputPath: outputPath})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	_, err = io.Copy(out, in)
	return err
}

func (e *Engine) formatSpeechWithSource(agent, cwd, text string, source types.SpeakSource) string {
	e.mu.Lock()
	mode := e.cfg.Audio.AnnounceSource
	if mode == "" {
		mode = "on-change"
	}
	if mode == "never" || source == types.SourceCLI {
		e.mu.Unlock()
		return text
	}
	proj := condense.ProjectNameFromCwd(cwd)
	sourceKey := agent + ":" + proj
	shouldAnnounce := mode == "always" || e.lastAnnouncedKey != sourceKey
	e.lastAnnouncedKey = sourceKey
	e.mu.Unlock()

	if !shouldAnnounce {
		return text
	}
	if proj != "" {
		return fmt.Sprintf("%s in %s. %s", agent, proj, text)
	}
	return fmt.Sprintf("%s. %s", agent, text)
}

func (e *Engine) enqueueItem(item queueItem) {
	e.mu.Lock()
	replacedInPlace := false
	var supersededID string

	if item.replaceKey != "" {
		for idx, existing := range e.queue {
			if existing.replaceKey == item.replaceKey {
				supersededID = existing.clipID
				if item.priority == types.PriorityUrgent {
					e.queue = append(e.queue[:idx], e.queue[idx+1:]...)
				} else {
					e.queue[idx] = item
					replacedInPlace = true
				}
				break
			}
		}
	}

	if !replacedInPlace {
		switch item.priority {
		case types.PriorityUrgent:
			e.queue = append([]queueItem{item}, e.queue...)
		case types.PriorityHigh:
			insertIdx := len(e.queue)
			for i, q := range e.queue {
				if q.priority != types.PriorityUrgent {
					insertIdx = i
					break
				}
			}
			e.queue = append(e.queue[:insertIdx], append([]queueItem{item}, e.queue[insertIdx:]...)...)
		default:
			e.queue = append(e.queue, item)
		}
	}

	shouldPreempt := item.priority == types.PriorityUrgent && e.playingClipID != "" && e.playingPriority != types.PriorityUrgent
	e.mu.Unlock()

	if supersededID != "" {
		st := types.StatusPlayed
		snk := types.SinkNone
		e.updateClip(supersededID, store.ClipPatch{Status: &st, Sink: &snk}, true)
	}
	e.emitQueueChanged()
	if shouldPreempt {
		e.Skip()
	}
}

func (e *Engine) kickDrain() {
	e.mu.Lock()
	if e.draining || e.isShutdown {
		e.mu.Unlock()
		return
	}
	e.draining = true
	e.bgWG.Add(1)
	e.mu.Unlock()
	go func() {
		defer e.bgWG.Done()
		e.drainQueue()
	}()
}

func (e *Engine) drainQueue() {
	for {
		e.mu.Lock()
		if e.isShutdown || len(e.queue) == 0 {
			e.draining = false
			waiters := e.idleWaiters
			e.idleWaiters = nil
			e.mu.Unlock()
			for _, ch := range waiters {
				close(ch)
			}
			return
		}
		item := e.queue[0]
		e.queue = e.queue[1:]
		e.mu.Unlock()

		clip := e.Store.Get(item.clipID)
		if clip == nil || clip.AudioPath == "" {
			e.emitQueueChanged()
			continue
		}

		if !item.expiresAt.IsZero() && time.Now().After(item.expiresAt) {
			st := types.StatusUnheard
			snk := types.SinkUnheard
			e.updateClip(clip.ID, store.ClipPatch{Status: &st, Sink: &snk}, true)
			e.emitQueueChanged()
			continue
		}

		ctx := context.Background()
		rex := e.safeGetSpeakerStatus(ctx)
		desktop := e.safeGetDesktopPresence(ctx)

		e.mu.Lock()
		streaming := rex.Streaming
		e.lastRexStreaming = &streaming
		route := e.computeActiveRouteLocked(rex, desktop)
		effectiveMode := e.resolveEffectiveModeLocked(clip.BlockID, clip.Cwd)
		muted := e.muted
		desktopLocal := e.isDesktopActiveForAutoLocked(desktop)
		preferDevice := e.cfg.Audio.PreferDevice
		e.mu.Unlock()
		e.checkPresenceAndRouteChange(rex, desktop, route)

		if muted {
			st := types.StatusUnheard
			snk := types.SinkUnheard
			e.updateClip(clip.ID, store.ClipPatch{Status: &st, Sink: &snk}, true)
			e.emitQueueChanged()
			continue
		}

		if rex.Streaming {
			dev := rex.Device
			if dev == "" {
				dev = "Rex Speaker"
			}
			e.playClip(*clip, dev, types.SinkRexSpeaker, item.priority)
			continue
		}

		if effectiveMode == types.ModeOn ||
			(effectiveMode == types.ModeAuto && desktopLocal) ||
			item.priority == types.PriorityUrgent ||
			item.source == types.SourceCLI ||
			item.forceSpeak ||
			item.replay {
			e.playClip(*clip, preferDevice, types.SinkLocal, item.priority)
			continue
		}

		// Away: archive as unheard and notify once.
		st := types.StatusUnheard
		snk := types.SinkUnheard
		unheard := e.updateClip(clip.ID, store.ClipPatch{Status: &st, Sink: &snk}, true)
		if unheard == nil {
			unheard = clip
		}
		e.emitQueueChanged()
		if !item.suppressAutoNotify && e.notifier != nil && e.notifier.IsConfigured() && unheard.NotifiedAt == "" {
			clickURL := e.buildNotifyClickURL(*unheard)
			res := e.notifier.Notify(ctx, *unheard, types.NotifyOptions{ClickURL: clickURL})
			if res.Sent {
				now := time.Now().UTC().Format(time.RFC3339Nano)
				e.updateClip(unheard.ID, store.ClipPatch{NotifiedAt: &now}, true)
			}
		}
	}
}

func (e *Engine) buildNotifyClickURL(clip types.ClipRecord) string {
	e.mu.Lock()
	base := strings.TrimRight(strings.TrimSpace(e.cfg.Ntfy.ClipBaseURL), "/")
	e.mu.Unlock()
	if base != "" && clip.ID != "" {
		return base + "/clips/" + url.PathEscape(clip.ID) + "/audio"
	}
	return ""
}

func (e *Engine) playClip(clip types.ClipRecord, device string, sink types.AudioSink, priority types.SpeakPriority) {
	ctx, cancel := context.WithCancel(context.Background())

	e.mu.Lock()
	if e.isShutdown {
		e.mu.Unlock()
		cancel()
		return
	}
	e.playingClipID = clip.ID
	e.playingPriority = priority
	e.playingSink = sink
	e.currentCancel = cancel
	e.mu.Unlock()

	stPlaying := types.StatusPlaying
	playingClip := e.updateClip(clip.ID, store.ClipPatch{Status: &stPlaying, Sink: &sink}, false)
	if playingClip == nil {
		playingClip = &clip
	}
	e.EmitEvent(types.EventClipPlaying, map[string]any{"clip": *playingClip, "sink": sink})
	e.emitQueueChanged()

	var duckLevel *float64
	if sink == types.SinkLocal {
		e.mu.Lock()
		duckEnabled := e.cfg.Audio.DuckOtherAudio == nil || *e.cfg.Audio.DuckOtherAudio
		if duckEnabled {
			lvl := 0.25
			if e.cfg.Audio.DuckLevel != nil {
				lvl = *e.cfg.Audio.DuckLevel
			}
			duckLevel = &lvl
		}
		e.mu.Unlock()
	}

	err := e.player.Play(ctx, clip.AudioPath, types.AudioPlayOptions{Device: device, DuckLevel: duckLevel})

	var finished *types.ClipRecord
	if err == nil || ctx.Err() != nil {
		stPlayed := types.StatusPlayed
		finished = e.updateClip(clip.ID, store.ClipPatch{Status: &stPlayed, Sink: &sink}, false)
	} else {
		stFailed := types.StatusFailed
		errMsg := err.Error()
		finished = e.updateClip(clip.ID, store.ClipPatch{Status: &stFailed, Sink: &sink, Error: &errMsg}, false)
	}
	if finished == nil {
		finished = playingClip
	}

	cancel()
	e.mu.Lock()
	if e.playingClipID == clip.ID {
		e.playingClipID = ""
		e.playingPriority = ""
		e.playingSink = ""
		e.currentCancel = nil
	}
	e.mu.Unlock()

	e.EmitEvent(types.EventClipFinished, map[string]any{"clip": *finished, "sink": sink})
	e.emitQueueChanged()
}

func (e *Engine) PlayCue(ctx context.Context, req types.CueRequest) (types.CueResponse, error) {
	if !types.IsValidCueName(string(req.Cue)) {
		return types.CueResponse{}, fmt.Errorf("invalid cue name: %s", req.Cue)
	}
	e.mu.Lock()
	dataDir := e.cfg.DataDir
	busy := e.playingClipID != "" || e.player.IsPlaying()
	muted := e.muted
	e.mu.Unlock()

	cuePath, err := audio.ResolveCueAudioPath(req.Cue, dataDir)
	if err != nil {
		return types.CueResponse{}, err
	}

	emitAndReturn := func(resp types.CueResponse) (types.CueResponse, error) {
		e.EmitEvent(types.EventCuePlayed, map[string]any{
			"ok":     resp.OK,
			"cue":    resp.Cue,
			"played": resp.Played,
			"sink":   resp.Sink,
			"reason": resp.Reason,
		})
		return resp, nil
	}

	if busy {
		return emitAndReturn(types.CueResponse{OK: true, Cue: req.Cue, Played: false, Sink: types.SinkNone, Reason: "busy"})
	}
	if muted && !req.ForcePlay {
		return emitAndReturn(types.CueResponse{OK: true, Cue: req.Cue, Played: false, Sink: types.SinkNone, Reason: "muted"})
	}

	rex := e.safeGetSpeakerStatus(ctx)
	desktop := e.safeGetDesktopPresence(ctx)
	e.mu.Lock()
	route := e.computeActiveRouteLocked(rex, desktop)
	effectiveMode := e.resolveEffectiveModeLocked(req.BlockID, req.Cwd)
	desktopLocal := e.isDesktopActiveForAutoLocked(desktop)
	preferDevice := e.cfg.Audio.PreferDevice
	e.mu.Unlock()
	e.checkPresenceAndRouteChange(rex, desktop, route)

	var sink types.AudioSink
	var device string
	if rex.Streaming {
		sink = types.SinkRexSpeaker
		device = rex.Device
		if device == "" {
			device = "Rex Speaker"
		}
	} else if req.ForcePlay || effectiveMode == types.ModeOn || (effectiveMode == types.ModeAuto && desktopLocal) {
		sink = types.SinkLocal
		device = preferDevice
	} else {
		reason := "away"
		if effectiveMode == types.ModeOff {
			reason = "mode-off"
		}
		return emitAndReturn(types.CueResponse{OK: true, Cue: req.Cue, Played: false, Sink: types.SinkNone, Reason: reason})
	}

	if err := e.player.Play(ctx, cuePath, types.AudioPlayOptions{Device: device}); err != nil {
		return emitAndReturn(types.CueResponse{OK: true, Cue: req.Cue, Played: false, Sink: types.SinkNone, Reason: err.Error()})
	}
	return emitAndReturn(types.CueResponse{OK: true, Cue: req.Cue, Played: true, Sink: sink})
}

func (e *Engine) Briefing(ctx context.Context, req types.BriefingRequest) (types.BriefingResponse, error) {
	status := req.Status
	if status == "" {
		status = types.StatusUnheard
	}
	limit := req.Limit
	if limit <= 0 {
		limit = 30
	}

	matched := e.Store.List(store.ClipListFilter{
		Statuses: []types.ClipStatus{status},
		Agent:    req.Agent,
		Project:  req.Project,
	})
	if strings.TrimSpace(req.SinceISO) != "" {
		if sinceTime, err := time.Parse(time.RFC3339Nano, req.SinceISO); err == nil {
			filtered := matched[:0]
			for _, c := range matched {
				if ts, err := time.Parse(time.RFC3339Nano, c.CreatedAt); err == nil && !ts.Before(sinceTime) {
					filtered = append(filtered, c)
				}
			}
			matched = filtered
		}
	}

	if len(matched) > limit {
		matched = matched[:limit]
	}
	// Reverse to oldest-first.
	for i, j := 0, len(matched)-1; i < j; i, j = i+1, j-1 {
		matched[i], matched[j] = matched[j], matched[i]
	}
	if len(matched) == 0 {
		return types.BriefingResponse{OK: true, IncludedClipIDs: []string{}, Reason: "no-clips"}, nil
	}

	e.mu.Lock()
	sumCfg := e.cfg.Summarize
	e.mu.Unlock()

	text := GenerateBriefingText(ctx, matched, sumCfg)
	if strings.TrimSpace(text) == "" {
		return types.BriefingResponse{OK: true, IncludedClipIDs: []string{}, Reason: "no-clips"}, nil
	}

	forceSpeak := true
	if req.ForceSpeak != nil {
		forceSpeak = *req.ForceSpeak
	}
	spoken, err := e.Speak(ctx, types.SpeakRequest{
		Text:       text,
		Agent:      "briefing",
		Kind:       types.KindBriefing,
		Title:      "Catchup briefing",
		Voice:      req.Voice,
		Autoplay:   req.Autoplay,
		ForceSpeak: forceSpeak,
		Source:     types.SourceHTTP,
	})
	if err != nil {
		return types.BriefingResponse{}, err
	}

	markedHeard := 0
	if req.MarkHeard == nil || *req.MarkHeard {
		stPlayed := types.StatusPlayed
		for _, c := range matched {
			if c.Status == types.StatusUnheard {
				e.updateClip(c.ID, store.ClipPatch{Status: &stPlayed}, true)
				markedHeard++
			}
		}
	}

	ids := make([]string, len(matched))
	for i, c := range matched {
		ids[i] = c.ID
	}
	return types.BriefingResponse{
		OK:              true,
		Clip:            &spoken.Clip,
		AudioURL:        spoken.AudioURL,
		IncludedClipIDs: ids,
		MarkedHeard:     markedHeard,
	}, nil
}

func (e *Engine) Read(ctx context.Context, req types.ReadRequest) (types.ReadResponse, error) {
	agent := strings.TrimSpace(req.Agent)
	if agent == "" {
		agent = "reader"
	}
	priority := req.Priority
	if priority == "" {
		priority = types.PriorityAmbient
	}

	if len(req.Segments) > 0 {
		segs := NormalizeSpeechSegments(req.Segments)
		if len(segs) == 0 {
			return types.ReadResponse{}, fmt.Errorf("no non-empty speech segments provided")
		}
		txt := strings.TrimSpace(req.Text)
		if txt == "" {
			parts := make([]string, len(segs))
			for i, s := range segs {
				parts[i] = s.Text
			}
			txt = strings.Join(parts, " ")
		}
		spoken, err := e.Speak(ctx, types.SpeakRequest{
			Text:       txt,
			Segments:   segs,
			Kind:       types.KindRead,
			Title:      req.Title,
			Voice:      req.Voice,
			Agent:      agent,
			Priority:   priority,
			Autoplay:   req.Autoplay,
			ForceSpeak: req.ForceSpeak,
			SessionID:  req.SessionID,
			BlockID:    req.BlockID,
			Cwd:        req.Cwd,
			Source:     types.SourceHTTP,
		})
		if err != nil {
			return types.ReadResponse{}, err
		}
		return types.ReadResponse{OK: true, Clip: spoken.Clip, AudioURL: spoken.AudioURL, ChunkCount: len(segs)}, nil
	}

	rawText := req.Text
	if strings.TrimSpace(rawText) == "" && strings.TrimSpace(req.FilePath) != "" {
		b, err := os.ReadFile(strings.TrimSpace(req.FilePath))
		if err != nil {
			return types.ReadResponse{}, err
		}
		rawText = string(b)
	}
	if strings.TrimSpace(rawText) == "" {
		return types.ReadResponse{}, fmt.Errorf("missing text, filePath, or segments for read-aloud")
	}

	projCfg := config.LoadProjectConfig(req.Cwd)
	e.mu.Lock()
	sumCfg := config.MergeSummarizeConfig(e.cfg.Summarize, projCfg)
	e.mu.Unlock()

	chunks := PrepareReadAloudChunks(ctx, rawText, req.Mode, req.Title, 0, sumCfg)
	if len(chunks) == 0 {
		return types.ReadResponse{}, fmt.Errorf("no readable text content found")
	}

	pause := 180
	segs := make([]types.SpeechSegment, len(chunks))
	for i, ch := range chunks {
		segs[i] = types.SpeechSegment{Text: ch, Voice: req.Voice, PauseMs: &pause}
	}
	title := strings.TrimSpace(req.Title)
	if title == "" && req.FilePath != "" {
		title = filepath.Base(req.FilePath)
	}

	spoken, err := e.Speak(ctx, types.SpeakRequest{
		Text:       strings.Join(chunks, " "),
		RawText:    rawText,
		Segments:   segs,
		Kind:       types.KindRead,
		Title:      title,
		Voice:      req.Voice,
		Agent:      agent,
		Priority:   priority,
		Autoplay:   req.Autoplay,
		ForceSpeak: req.ForceSpeak,
		SessionID:  req.SessionID,
		BlockID:    req.BlockID,
		Cwd:        req.Cwd,
		Source:     types.SourceHTTP,
	})
	if err != nil {
		return types.ReadResponse{}, err
	}
	return types.ReadResponse{OK: true, Clip: spoken.Clip, AudioURL: spoken.AudioURL, ChunkCount: len(chunks)}, nil
}

func (e *Engine) Ask(ctx context.Context, req types.AskRequest) (types.AskResponse, error) {
	prompt, err := e.prompts.Create(CreatePromptInput{
		Question:  req.Question,
		Choices:   req.Choices,
		TimeoutMs: req.TimeoutMs,
		Agent:     req.Agent,
		SessionID: req.SessionID,
		BlockID:   req.BlockID,
		Cwd:       req.Cwd,
	})
	if err != nil {
		return types.AskResponse{}, err
	}

	rex := e.safeGetSpeakerStatus(ctx)
	desktop := e.safeGetDesktopPresence(ctx)
	e.mu.Lock()
	effectiveMode := e.resolveEffectiveModeLocked(req.BlockID, req.Cwd)
	muted := e.muted
	desktopLocal := e.isDesktopActiveForAutoLocked(desktop)
	clipBaseURL := strings.TrimRight(strings.TrimSpace(e.cfg.Ntfy.ClipBaseURL), "/")
	e.mu.Unlock()

	willPlayLive := !muted && (rex.Streaming || effectiveMode == types.ModeOn || (effectiveMode == types.ModeAuto && desktopLocal) || req.ForceSpeak)

	var clipPtr *types.ClipRecord
	var audioURL string
	if strings.TrimSpace(prompt.Question) != "" {
		autoplay := true
		spoken, err := e.speakInternal(ctx, types.SpeakRequest{
			Text:       prompt.Question,
			Agent:      prompt.Agent,
			Voice:      req.Voice,
			SessionID:  req.SessionID,
			BlockID:    req.BlockID,
			Cwd:        req.Cwd,
			Cue:        types.CuePrompt,
			Kind:       types.KindPrompt,
			Title:      "Prompt",
			Priority:   types.PriorityHigh,
			Autoplay:   &autoplay,
			ForceSpeak: req.ForceSpeak,
			Source:     types.SourceHTTP,
		}, true)
		if err != nil {
			return types.AskResponse{}, err
		}
		clipCopy := spoken.Clip
		clipPtr = &clipCopy
		audioURL = spoken.AudioURL
		if clipCopy.ID != "" {
			if updated := e.prompts.AttachClip(prompt.ID, clipCopy.ID); updated != nil {
				prompt = *updated
			}
		}

		if !willPlayLive && !muted && e.notifier != nil && e.notifier.IsConfigured() {
			var actions []types.NtfyAction
			if clipBaseURL != "" && len(prompt.Choices) > 0 {
				limit := min(3, len(prompt.Choices))
				for i := 0; i < limit; i++ {
					choice := prompt.Choices[i]
					bodyBytes, _ := json.Marshal(map[string]string{"answer": choice, "answeredBy": "ntfy"})
					bodyStr := string(bodyBytes)
					clearVal := true
					actions = append(actions, types.NtfyAction{
						Action:  "http",
						Label:   choice,
						URL:     fmt.Sprintf("%s/prompts/%s/respond", clipBaseURL, url.PathEscape(prompt.ID)),
						Method:  "POST",
						Headers: map[string]string{"Content-Type": "application/json"},
						Body:    &bodyStr,
						Clear:   &clearVal,
					})
				}
			}
			clickURL := e.buildNotifyClickURL(clipCopy)
			res := e.notifier.Notify(ctx, clipCopy, types.NotifyOptions{
				ClickURL: clickURL,
				Actions:  actions,
				Tags:     "question",
				Priority: "high",
			})
			if res.Sent && clipCopy.ID != "" {
				now := time.Now().UTC().Format(time.RFC3339Nano)
				if updated := e.updateClip(clipCopy.ID, store.ClipPatch{NotifiedAt: &now}, true); updated != nil {
					clipPtr = updated
				}
			}
		}
	}

	if req.Wait {
		if resolved := e.prompts.WaitForResolution(prompt.ID, req.TimeoutMs); resolved != nil {
			prompt = *resolved
		}
	}

	return types.AskResponse{
		OK:       true,
		Prompt:   prompt,
		Clip:     clipPtr,
		AudioURL: audioURL,
	}, nil
}

func (e *Engine) RespondPrompt(id, answer, answeredBy string) PromptRespondResult {
	return e.prompts.Respond(id, answer, answeredBy)
}

func (e *Engine) GetPrompt(id string) *types.PromptRecord {
	return e.prompts.Get(id)
}

func (e *Engine) ListPrompts(filter PromptListFilter) []types.PromptRecord {
	return e.prompts.List(filter)
}

func (e *Engine) Transcribe(ctx context.Context, audioBytes []byte, opts types.TranscribeOptions) (types.TranscribeResult, error) {
	if e.stt == nil {
		return types.TranscribeResult{}, fmt.Errorf("STT backend is not available on this daemon")
	}
	res, err := e.stt.Transcribe(ctx, audioBytes, opts)
	if err != nil {
		return types.TranscribeResult{}, err
	}
	repliedBlock := strings.TrimSpace(opts.BlockID)
	if repliedBlock == "" && strings.TrimSpace(opts.ReplyToClipID) != "" {
		if c := e.Store.Get(strings.TrimSpace(opts.ReplyToClipID)); c != nil && c.BlockID != "" {
			repliedBlock = c.BlockID
		}
	}
	res.RepliedToBlockID = repliedBlock
	return res, nil
}

func (e *Engine) Replay(clipID string) *types.ClipRecord {
	var clip *types.ClipRecord
	if clipID != "" {
		clip = e.Store.Get(clipID)
	} else {
		clip = e.Store.Latest()
	}
	if clip == nil || clip.AudioPath == "" {
		return nil
	}
	stQueued := types.StatusQueued
	updated := e.updateClip(clip.ID, store.ClipPatch{Status: &stQueued}, true)
	if updated == nil {
		updated = clip
	}
	e.mu.Lock()
	e.queue = append([]queueItem{{
		clipID:     clip.ID,
		source:     types.SourceCLI,
		forceSpeak: true,
		priority:   types.PriorityHigh,
		replay:     true,
	}}, e.queue...)
	e.mu.Unlock()
	e.emitQueueChanged()
	e.kickDrain()
	return updated
}

func (e *Engine) Stop() (stopped bool, cleared int) {
	e.mu.Lock()
	clearedItems := append([]queueItem(nil), e.queue...)
	e.queue = nil
	wasPlaying := e.playingClipID != "" || e.player.IsPlaying()
	cancel := e.currentCancel
	e.mu.Unlock()

	stUnheard := types.StatusUnheard
	snkUnheard := types.SinkUnheard
	for _, it := range clearedItems {
		e.updateClip(it.clipID, store.ClipPatch{Status: &stUnheard, Sink: &snkUnheard}, true)
	}
	if cancel != nil {
		cancel()
	}
	e.player.Stop()
	if len(clearedItems) > 0 || wasPlaying {
		e.emitQueueChanged()
	}
	return wasPlaying || len(clearedItems) > 0, len(clearedItems)
}

func (e *Engine) Skip() (skipped bool, clipID string) {
	e.mu.Lock()
	clipID = e.playingClipID
	playing := clipID != "" || e.player.IsPlaying()
	cancel := e.currentCancel
	e.mu.Unlock()
	if !playing {
		return false, ""
	}
	if cancel != nil {
		cancel()
	}
	e.player.Stop()
	return true, clipID
}

func (e *Engine) SetMuted(muted bool) bool {
	e.mu.Lock()
	changed := e.muted != muted
	e.muted = muted
	route := types.RouteSilent
	if !e.muted {
		switch e.mode {
		case types.ModeOff:
			route = types.RouteSilent
		case types.ModeOn:
			route = types.RouteLocal
		default:
			if e.lastActiveRoute != "" {
				route = e.lastActiveRoute
			}
		}
	}
	e.mu.Unlock()
	if changed {
		e.emitRouteChanged(route)
	}
	return muted
}

func (e *Engine) SetMode(mode types.VoiceMode, blockID string) (types.VoiceMode, map[string]types.VoiceMode) {
	e.mu.Lock()
	changed := false
	if blockID != "" {
		e.paneModes[blockID] = mode
	} else {
		changed = e.mode != mode
		e.mode = mode
		e.cfg.Mode = mode
	}
	curMode := e.mode
	pm := make(map[string]types.VoiceMode, len(e.paneModes))
	for k, v := range e.paneModes {
		pm[k] = v
	}
	route := types.RouteSilent
	if !e.muted && e.mode != types.ModeOff {
		if e.mode == types.ModeOn {
			route = types.RouteLocal
		} else if e.lastActiveRoute != "" {
			route = e.lastActiveRoute
		}
	}
	e.mu.Unlock()

	if changed {
		e.emitRouteChanged(route)
	}
	return curMode, pm
}

func (e *Engine) ClearPaneMode(blockID string) (types.VoiceMode, map[string]types.VoiceMode) {
	e.mu.Lock()
	delete(e.paneModes, blockID)
	curMode := e.mode
	pm := make(map[string]types.VoiceMode, len(e.paneModes))
	for k, v := range e.paneModes {
		pm[k] = v
	}
	e.mu.Unlock()
	return curMode, pm
}

func (e *Engine) UpdateConfig(patch types.ConfigUpdatePatch) types.RexVoiceConfig {
	e.mu.Lock()
	routeChanged := false

	if patch.Mode != nil && types.IsValidMode(string(*patch.Mode)) {
		if e.mode != *patch.Mode {
			routeChanged = true
		}
		e.mode = *patch.Mode
		e.cfg.Mode = *patch.Mode
	}
	if a := patch.Audio; a != nil {
		if a.CatchupOnRexReconnect != nil {
			e.cfg.Audio.CatchupOnRexReconnect = *a.CatchupOnRexReconnect
		}
		if a.AnnounceSource != nil && (*a.AnnounceSource == "on-change" || *a.AnnounceSource == "always" || *a.AnnounceSource == "never") {
			e.cfg.Audio.AnnounceSource = *a.AnnounceSource
		}
		if a.SubagentMode != nil {
			if m := strings.ToLower(strings.TrimSpace(string(*a.SubagentMode))); types.IsValidSubagentMode(m) {
				e.cfg.Audio.SubagentMode = types.SubagentMode(m)
			}
		}
		if a.SubagentCue != nil {
			if c := strings.ToLower(strings.TrimSpace(string(*a.SubagentCue))); types.IsValidCueName(c) {
				e.cfg.Audio.SubagentCue = types.CueName(c)
			}
		}
		if a.MaxClips != nil && *a.MaxClips >= 10 {
			e.cfg.Audio.MaxClips = *a.MaxClips
		}
		if a.PreferDevice != nil {
			e.cfg.Audio.PreferDevice = strings.TrimSpace(*a.PreferDevice)
		}
		if a.DesktopPresenceInAuto != nil {
			v := *a.DesktopPresenceInAuto
			e.cfg.Audio.DesktopPresenceInAuto = &v
			routeChanged = true
		}
		if a.DesktopIdleThresholdSec != nil && *a.DesktopIdleThresholdSec >= 10 {
			e.cfg.Audio.DesktopIdleThresholdSec = *a.DesktopIdleThresholdSec
		}
		if a.SuppressDuringMicUse != nil {
			v := *a.SuppressDuringMicUse
			e.cfg.Audio.SuppressDuringMicUse = &v
			routeChanged = true
		}
		if a.DuckOtherAudio != nil {
			v := *a.DuckOtherAudio
			e.cfg.Audio.DuckOtherAudio = &v
		}
		if a.DuckLevel != nil && !math.IsNaN(*a.DuckLevel) && !math.IsInf(*a.DuckLevel, 0) && *a.DuckLevel >= 0 && *a.DuckLevel <= 1 {
			v := *a.DuckLevel
			e.cfg.Audio.DuckLevel = &v
		}
	}
	if t := patch.TTS; t != nil {
		if t.Backend != nil {
			switch *t.Backend {
			case "auto", "pocket-tts", "kokoro", "say", "http":
				e.cfg.TTS.Backend = *t.Backend
			}
		}
		if t.IdleTimeoutMs != nil && *t.IdleTimeoutMs >= 0 {
			e.cfg.TTS.IdleTimeoutMs = *t.IdleTimeoutMs
		}
		if t.DefaultVoice != nil {
			e.cfg.TTS.DefaultVoice = strings.TrimSpace(*t.DefaultVoice)
		}
		for agent, voice := range t.AgentVoices {
			if v := strings.TrimSpace(voice); v != "" {
				e.cfg.TTS.AgentVoices[agent] = v
			}
		}
		if t.HTTPURL != nil {
			e.cfg.TTS.HTTPURL = strings.TrimSpace(*t.HTTPURL)
		}
		if t.HTTPModel != nil {
			e.cfg.TTS.HTTPModel = strings.TrimSpace(*t.HTTPModel)
		}
		if t.SayVoice != nil {
			e.cfg.TTS.SayVoice = strings.TrimSpace(*t.SayVoice)
		}
	}
	if st := patch.STT; st != nil {
		if st.Backend != nil {
			switch *st.Backend {
			case "auto", "local-whisper", "http":
				e.cfg.STT.Backend = *st.Backend
			}
		}
		if st.IdleTimeoutMs != nil && *st.IdleTimeoutMs >= 0 {
			e.cfg.STT.IdleTimeoutMs = *st.IdleTimeoutMs
		}
		if st.HTTPURL != nil {
			e.cfg.STT.HTTPURL = strings.TrimSpace(*st.HTTPURL)
		}
		if st.HTTPAPIKey != nil {
			e.cfg.STT.HTTPAPIKey = strings.TrimSpace(*st.HTTPAPIKey)
		}
		if st.HTTPModel != nil {
			e.cfg.STT.HTTPModel = strings.TrimSpace(*st.HTTPModel)
		}
		if st.LocalBin != nil {
			e.cfg.STT.LocalBin = strings.TrimSpace(*st.LocalBin)
		}
		if st.LocalModel != nil {
			e.cfg.STT.LocalModel = strings.TrimSpace(*st.LocalModel)
		}
		if st.LocalPort != nil && *st.LocalPort > 0 {
			e.cfg.STT.LocalPort = *st.LocalPort
		}
		if st.Language != nil {
			e.cfg.STT.Language = strings.TrimSpace(*st.Language)
		}
	}
	if s := patch.Summarize; s != nil {
		if s.URL != nil {
			e.cfg.Summarize.URL = strings.TrimSpace(*s.URL)
		}
		if s.Model != nil {
			e.cfg.Summarize.Model = strings.TrimSpace(*s.Model)
		}
		if s.APIKey != nil {
			e.cfg.Summarize.APIKey = strings.TrimSpace(*s.APIKey)
		}
		if s.Prompt != nil {
			e.cfg.Summarize.Prompt = strings.TrimSpace(*s.Prompt)
		}
		if s.Command != nil {
			e.cfg.Summarize.Command = strings.TrimSpace(*s.Command)
		}
		if s.TimeoutMs != nil {
			if *s.TimeoutMs > 0 {
				e.cfg.Summarize.TimeoutMs = *s.TimeoutMs
			} else {
				e.cfg.Summarize.TimeoutMs = 0
			}
		}
		if s.MaxDirectChars != nil && *s.MaxDirectChars > 0 {
			e.cfg.Summarize.MaxDirectChars = *s.MaxDirectChars
		}
		if s.MaxSpokenChars != nil && *s.MaxSpokenChars > 0 {
			e.cfg.Summarize.MaxSpokenChars = *s.MaxSpokenChars
		}
	}
	if n := patch.Ntfy; n != nil {
		if n.Enabled != nil {
			e.cfg.Ntfy.Enabled = *n.Enabled
			routeChanged = true
		}
		if n.ServerURL != nil && strings.TrimSpace(*n.ServerURL) != "" {
			e.cfg.Ntfy.ServerURL = strings.TrimSpace(*n.ServerURL)
		}
		if n.Topic != nil {
			e.cfg.Ntfy.Topic = strings.TrimSpace(*n.Topic)
			routeChanged = true
		}
		if n.Token != nil {
			e.cfg.Ntfy.Token = strings.TrimSpace(*n.Token)
		}
		if n.ClipBaseURL != nil {
			e.cfg.Ntfy.ClipBaseURL = strings.TrimSpace(*n.ClipBaseURL)
		}
		if n.Priority != nil {
			switch *n.Priority {
			case "min", "low", "default", "high", "urgent":
				e.cfg.Ntfy.Priority = *n.Priority
			}
		}
	}

	route := types.RouteSilent
	if !e.muted && e.mode != types.ModeOff {
		if e.mode == types.ModeOn {
			route = types.RouteLocal
		} else if e.lastActiveRoute != "" {
			route = e.lastActiveRoute
		}
	}
	cfgPath := e.ConfigPath
	e.mu.Unlock()

	snap := e.ConfigSnapshot()
	if routeChanged {
		e.emitRouteChanged(route)
	}
	if cfgPath != "" {
		_ = config.Save(snap, cfgPath)
	}
	return snap
}

func (e *Engine) Catchup(forceSpeak bool) (int, []string) {
	unheard := e.Store.List(store.ClipListFilter{Statuses: []types.ClipStatus{types.StatusUnheard}})
	// Oldest first.
	for i, j := 0, len(unheard)-1; i < j; i, j = i+1, j-1 {
		unheard[i], unheard[j] = unheard[j], unheard[i]
	}

	e.mu.Lock()
	already := make(map[string]bool, len(e.queue)+1)
	if e.playingClipID != "" {
		already[e.playingClipID] = true
	}
	for _, q := range e.queue {
		already[q.clipID] = true
	}
	var toQueue []types.ClipRecord
	for _, c := range unheard {
		if c.AudioPath == "" || already[c.ID] {
			continue
		}
		already[c.ID] = true
		toQueue = append(toQueue, c)
	}
	e.mu.Unlock()

	clipIDs := make([]string, 0, len(toQueue))
	stQueued := types.StatusQueued
	for _, c := range toQueue {
		e.updateClip(c.ID, store.ClipPatch{Status: &stQueued}, true)
		src := c.Source
		if src == "" {
			src = types.SourceCLI
		}
		prio := c.Priority
		if prio == "" {
			prio = types.PriorityNormal
		}
		e.mu.Lock()
		e.queue = append(e.queue, queueItem{
			clipID:     c.ID,
			source:     src,
			forceSpeak: forceSpeak,
			priority:   prio,
		})
		e.mu.Unlock()
		clipIDs = append(clipIDs, c.ID)
	}

	if len(clipIDs) > 0 {
		e.emitQueueChanged()
		e.kickDrain()
	}
	return len(clipIDs), clipIDs
}

func (e *Engine) Health(ctx context.Context) types.DaemonHealth {
	rex := e.safeGetSpeakerStatus(ctx)
	desktop := e.safeGetDesktopPresence(ctx)
	unheardCount := e.Store.CountByStatus(types.StatusUnheard)

	e.mu.Lock()
	route := e.computeActiveRouteLocked(rex, desktop)
	pm := make(map[string]types.VoiceMode, len(e.paneModes))
	for k, v := range e.paneModes {
		pm[k] = v
	}
	h := types.DaemonHealth{
		OK:              !e.isShutdown,
		PID:             os.Getpid(),
		UptimeMs:        time.Since(e.startedAt).Milliseconds(),
		Mode:            e.mode,
		Muted:           e.muted,
		PaneModes:       pm,
		QueueLength:     len(e.queue),
		UnheardCount:    unheardCount,
		PendingPrompts:  e.prompts.PendingCount(),
		PlayingClipID:   e.playingClipID,
		TTS:             e.tts.Status(),
		RexSpeaker:      rex,
		DesktopPresence: &desktop,
		ActiveRoute:     route,
		DataDir:         e.cfg.DataDir,
		Port:            e.cfg.Port,
	}
	if e.stt != nil {
		st := e.stt.Status()
		h.STT = &st
	}
	e.mu.Unlock()

	e.checkPresenceAndRouteChange(rex, desktop, route)
	return h
}

func (e *Engine) WaitForIdle() {
	e.mu.Lock()
	if !e.draining && len(e.queue) == 0 && e.playingClipID == "" {
		e.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	e.idleWaiters = append(e.idleWaiters, ch)
	e.mu.Unlock()
	<-ch
}

func (e *Engine) reconnectLoop(interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-e.stopReconnectCh:
			return
		case <-ticker.C:
			e.pollReconnect()
		}
	}
}

func (e *Engine) pollReconnect() {
	e.mu.Lock()
	if e.isShutdown {
		e.mu.Unlock()
		return
	}
	playingOnRex := e.playingSink == types.SinkRexSpeaker
	wantCatchup := !e.muted && e.cfg.Audio.CatchupOnRexReconnect && e.Store.CountByStatus(types.StatusUnheard) > 0
	hasSubscribers := len(e.eventListeners) > 0
	e.mu.Unlock()

	if !playingOnRex && !wantCatchup && !hasSubscribers {
		return
	}

	ctx := context.Background()
	status := e.safeGetSpeakerStatus(ctx)
	var desktop *types.DesktopPresenceStatus
	if hasSubscribers {
		d := e.safeGetDesktopPresence(ctx)
		desktop = &d
	}

	e.mu.Lock()
	var wasStreaming *bool
	if e.lastRexStreaming != nil {
		v := *e.lastRexStreaming
		wasStreaming = &v
	}
	cur := status.Streaming
	e.lastRexStreaming = &cur
	muted := e.muted
	var route types.ActiveRouteTarget
	if desktop != nil {
		route = e.computeActiveRouteLocked(status, *desktop)
	}
	e.mu.Unlock()

	if desktop != nil {
		e.checkPresenceAndRouteChange(status, *desktop, route)
	}
	if muted {
		return
	}
	if playingOnRex && !status.Streaming {
		e.Stop()
		return
	}
	if wantCatchup && wasStreaming != nil && !*wasStreaming && status.Streaming {
		e.Catchup(false)
	}
}

func (e *Engine) Shutdown(ctx context.Context) {
	e.mu.Lock()
	if e.isShutdown {
		e.mu.Unlock()
		return
	}
	e.isShutdown = true
	e.queue = nil
	cancel := e.currentCancel
	waiters := e.idleWaiters
	e.idleWaiters = nil
	e.eventListeners = make(map[int]func(types.VoiceEvent))
	e.mu.Unlock()

	e.reconnectStopOnce.Do(func() { close(e.stopReconnectCh) })

	if cancel != nil {
		cancel()
	}
	e.player.Stop()
	e.bgWG.Wait()
	e.prompts.Dispose()
	if e.tts != nil {
		_ = e.tts.Unload(ctx)
	}
	if e.stt != nil {
		_ = e.stt.Unload(ctx)
	}
	for _, ch := range waiters {
		close(ch)
	}
}
