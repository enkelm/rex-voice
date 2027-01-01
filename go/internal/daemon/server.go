package daemon

import (
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/enkelm/rex-voice/internal/audio"
	"github.com/enkelm/rex-voice/internal/store"
	"github.com/enkelm/rex-voice/internal/types"
)

//go:embed webui.html
var webUIHTML []byte

var PocketTtsVoices = []string{
	"alba", "marius", "javert", "jean", "fantine", "cosette", "eponine", "azelma",
}

const (
	maxBodyBytes      = 2 * 1024 * 1024
	maxAudioBodyBytes = 15 * 1024 * 1024
	maxAudioJSONBytes = 20 * 1024 * 1024
	sseHeartbeat      = 25 * time.Second
)

type ServerOptions struct {
	Host       string
	Port       int
	OnShutdown func()
}

type Server struct {
	engine     *Engine
	host       string
	reqPort    int
	boundPort  int
	onShutdown func()
	httpSrv    *http.Server
	ln         net.Listener

	sseMu      sync.Mutex
	sseCancels map[int]context.CancelFunc
	nextSSEID  int
}

func NewServer(engine *Engine, opts ServerOptions) *Server {
	cfg := engine.ConfigSnapshot()
	host := opts.Host
	if host == "" {
		host = cfg.Host
	}
	port := opts.Port
	if port == 0 {
		port = cfg.Port
	}
	s := &Server{
		engine:     engine,
		host:       host,
		reqPort:    port,
		boundPort:  port,
		onShutdown: opts.OnShutdown,
		sseCancels: make(map[int]context.CancelFunc),
	}
	s.httpSrv = &http.Server{Handler: http.HandlerFunc(s.handleRequest)}
	return s
}

func (s *Server) Port() int { return s.boundPort }

func (s *Server) BaseURL() string {
	return fmt.Sprintf("http://%s:%d", s.host, s.boundPort)
}

func (s *Server) Start() error {
	ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", s.host, s.reqPort))
	if err != nil {
		return err
	}
	s.ln = ln
	if addr, ok := ln.Addr().(*net.TCPAddr); ok {
		s.boundPort = addr.Port
	}
	go func() {
		_ = s.httpSrv.Serve(ln)
	}()
	return nil
}

func (s *Server) Stop(ctx context.Context) error {
	s.sseMu.Lock()
	for _, cancel := range s.sseCancels {
		cancel()
	}
	s.sseCancels = make(map[int]context.CancelFunc)
	s.sseMu.Unlock()

	if s.httpSrv == nil {
		return nil
	}
	return s.httpSrv.Shutdown(ctx)
}

func setCORS(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Range")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
}

func sendJSON(w http.ResponseWriter, status int, data any) {
	body, err := json.Marshal(data)
	if err != nil {
		body = []byte(`{"error":"json marshal failed"}`)
		status = http.StatusInternalServerError
	}
	setCORS(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func readJSONInto(r *http.Request, maxBytes int64, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil {
		return err
	}
	if int64(len(raw)) > maxBytes {
		return fmt.Errorf("request body too large")
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil
	}
	return json.Unmarshal([]byte(trimmed), dst)
}

func resolveModelsURL(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	lower := strings.ToLower(trimmed)
	if strings.HasSuffix(lower, "/models") {
		return trimmed
	}
	if strings.HasSuffix(lower, "/chat/completions") {
		return trimmed[:len(trimmed)-len("/chat/completions")] + "/models"
	}
	if strings.HasSuffix(lower, "/v1") {
		return trimmed + "/models"
	}
	return trimmed + "/v1/models"
}

func discoverOpenAIModels(ctx context.Context, baseURL, apiKey string) map[string]any {
	endpoint := resolveModelsURL(baseURL)
	cctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()

	req, err := http.NewRequestWithContext(cctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return map[string]any{"ok": false, "url": endpoint, "models": []types.DiscoveredModelInfo{}, "error": err.Error()}
	}
	if k := strings.TrimSpace(apiKey); k != "" {
		req.Header.Set("Authorization", "Bearer "+k)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return map[string]any{"ok": false, "url": endpoint, "models": []types.DiscoveredModelInfo{}, "error": err.Error()}
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return map[string]any{"ok": false, "url": endpoint, "models": []types.DiscoveredModelInfo{}, "error": fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}

	var payload struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return map[string]any{"ok": false, "url": endpoint, "models": []types.DiscoveredModelInfo{}, "error": err.Error()}
	}

	models := make([]types.DiscoveredModelInfo, 0, len(payload.Data))
	for _, item := range payload.Data {
		id, _ := item["id"].(string)
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		info := types.DiscoveredModelInfo{ID: id}
		if name, ok := item["name"].(string); ok {
			info.Name = strings.TrimSpace(name)
		}
		if owned, ok := item["owned_by"].(string); ok {
			info.OwnedBy = owned
		}
		if meta, ok := item["meta"].(map[string]any); ok {
			if ls, ok := meta["llamaswap"].(map[string]any); ok {
				if peer, ok := ls["peerID"].(string); ok {
					info.Peer = peer
				}
				if rawAliases, ok := ls["aliases"].([]any); ok {
					for _, a := range rawAliases {
						if s, ok := a.(string); ok && strings.TrimSpace(s) != "" {
							info.Aliases = append(info.Aliases, s)
						}
					}
				}
			}
		}
		if st, ok := item["status"].(map[string]any); ok {
			if v, ok := st["value"].(string); ok {
				info.Status = v
			}
		}
		models = append(models, info)
	}
	return map[string]any{"ok": true, "url": endpoint, "models": models}
}

func (s *Server) handleRequest(w http.ResponseWriter, r *http.Request) {
	setCORS(w)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	path := r.URL.Path
	q := r.URL.Query()

	switch {
	case r.Method == http.MethodGet && path == "/":
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Length", strconv.Itoa(len(webUIHTML)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(webUIHTML)
		return

	case r.Method == http.MethodGet && path == "/health":
		h := s.engine.Health(r.Context())
		h.Port = s.boundPort
		sendJSON(w, http.StatusOK, h)
		return

	case r.Method == http.MethodGet && path == "/presence":
		snap := s.engine.Presence(r.Context())
		sendJSON(w, http.StatusOK, map[string]any{
			"ok":              true,
			"rexSpeaker":      snap.RexSpeaker,
			"desktopPresence": snap.DesktopPresence,
			"activeRoute":     snap.ActiveRoute,
			"mode":            snap.Mode,
			"muted":           snap.Muted,
		})
		return

	case r.Method == http.MethodGet && path == "/events":
		s.handleSSE(w, r)
		return

	case (r.Method == http.MethodGet || r.Method == http.MethodHead) && path == "/feed.xml":
		filter := store.ClipListFilter{Agent: q.Get("agent")}
		if kp := q.Get("kind"); types.IsValidClipKind(kp) {
			filter.Kind = types.ClipKind(kp)
		}
		if lp := q.Get("limit"); lp != "" {
			if n, err := strconv.Atoi(lp); err == nil && n >= 0 {
				filter.Limit = n
				filter.HasLimit = true
			}
		}
		clips := s.engine.Store.List(filter)
		cfg := s.engine.ConfigSnapshot()
		base := strings.TrimRight(strings.TrimSpace(cfg.Ntfy.ClipBaseURL), "/")
		if base == "" {
			if r.Host != "" {
				base = "http://" + r.Host
			} else {
				base = s.BaseURL()
			}
		}
		xml := RenderPodcastFeedXML(clips, base)
		w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
		w.Header().Set("Content-Length", strconv.Itoa(len(xml)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, xml)
		}
		return

	case r.Method == http.MethodGet && path == "/config":
		sendJSON(w, http.StatusOK, map[string]any{
			"ok":           true,
			"config":       s.engine.ConfigSnapshot(),
			"configPath":   s.engine.ConfigPath,
			"pocketVoices": PocketTtsVoices,
		})
		return

	case r.Method == http.MethodPost && path == "/config":
		var patch types.ConfigUpdatePatch
		if err := readJSONInto(r, maxBodyBytes, &patch); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		updated := s.engine.UpdateConfig(patch)
		h := s.engine.Health(r.Context())
		h.Port = s.boundPort
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "config": updated, "health": h})
		return

	case r.Method == http.MethodGet && path == "/devices":
		cfg := s.engine.ConfigSnapshot()
		devices := audio.ListAudioDevices(r.Context(), cfg.Audio.NativePlayerBin)
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "devices": devices})
		return

	case r.Method == http.MethodGet && path == "/models":
		cfg := s.engine.ConfigSnapshot()
		reqURL := strings.TrimSpace(q.Get("url"))
		if reqURL == "" {
			reqURL = strings.TrimSpace(cfg.Summarize.URL)
		}
		if reqURL == "" {
			reqURL = "http://127.0.0.1:8000/v1"
		}
		sendJSON(w, http.StatusOK, discoverOpenAIModels(r.Context(), reqURL, cfg.Summarize.APIKey))
		return

	case r.Method == http.MethodPost && path == "/speak":
		var req types.SpeakRequest
		if err := readJSONInto(r, maxBodyBytes, &req); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if strings.TrimSpace(req.Text) == "" && len(req.Segments) == 0 {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing required string field: text (or non-empty segments)"})
			return
		}
		if req.Cue != "" && !types.IsValidCueName(string(req.Cue)) {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid cue"})
			return
		}
		if req.Source == "" {
			req.Source = types.SourceHTTP
		}
		res, err := s.engine.Speak(r.Context(), req)
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if res.Clip.ID != "" {
			res.AudioURL = fmt.Sprintf("%s/clips/%s/audio", s.BaseURL(), res.Clip.ID)
		}
		sendJSON(w, http.StatusOK, res)
		return

	case r.Method == http.MethodPost && path == "/cue":
		var req types.CueRequest
		if err := readJSONInto(r, maxBodyBytes, &req); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if !types.IsValidCueName(string(req.Cue)) {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid cue"})
			return
		}
		res, err := s.engine.PlayCue(r.Context(), req)
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		sendJSON(w, http.StatusOK, res)
		return

	case r.Method == http.MethodPost && path == "/briefing":
		var req types.BriefingRequest
		if err := readJSONInto(r, maxBodyBytes, &req); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		res, err := s.engine.Briefing(r.Context(), req)
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if res.Clip != nil && res.Clip.ID != "" {
			res.AudioURL = fmt.Sprintf("%s/clips/%s/audio", s.BaseURL(), res.Clip.ID)
		}
		sendJSON(w, http.StatusOK, res)
		return

	case r.Method == http.MethodPost && path == "/read":
		var req types.ReadRequest
		if err := readJSONInto(r, maxBodyBytes, &req); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if strings.TrimSpace(req.Text) == "" && strings.TrimSpace(req.FilePath) == "" && len(req.Segments) == 0 {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing required field: text, filePath, or segments"})
			return
		}
		res, err := s.engine.Read(r.Context(), req)
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if res.Clip.ID != "" {
			res.AudioURL = fmt.Sprintf("%s/clips/%s/audio", s.BaseURL(), res.Clip.ID)
		}
		sendJSON(w, http.StatusOK, res)
		return

	case r.Method == http.MethodPost && path == "/ask":
		var req types.AskRequest
		if err := readJSONInto(r, maxBodyBytes, &req); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if strings.TrimSpace(req.Question) == "" {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing required string field: question"})
			return
		}
		res, err := s.engine.Ask(r.Context(), req)
		if err != nil {
			sendJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if res.Clip != nil && res.Clip.ID != "" {
			res.AudioURL = fmt.Sprintf("%s/clips/%s/audio", s.BaseURL(), res.Clip.ID)
		}
		sendJSON(w, http.StatusOK, res)
		return

	case r.Method == http.MethodGet && path == "/prompts":
		filter := PromptListFilter{}
		if sp := q.Get("status"); types.IsValidPromptStatus(sp) {
			filter.Status = types.PromptStatus(sp)
		}
		if lp := q.Get("limit"); lp != "" {
			if n, err := strconv.Atoi(lp); err == nil && n >= 0 {
				filter.Limit = n
				filter.HasLimit = true
			}
		}
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "prompts": s.engine.ListPrompts(filter)})
		return

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/prompts/") && strings.HasSuffix(path, "/respond"):
		rawID := strings.TrimSuffix(strings.TrimPrefix(path, "/prompts/"), "/respond")
		promptID, _ := url.PathUnescape(rawID)
		ct := strings.ToLower(r.Header.Get("Content-Type"))
		var answer, answeredBy string
		if strings.HasPrefix(ct, "text/plain") {
			raw, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes))
			if err != nil {
				sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			answer = strings.TrimSpace(string(raw))
		} else {
			var body struct {
				Answer     string `json:"answer"`
				AnsweredBy string `json:"answeredBy"`
			}
			if err := readJSONInto(r, maxBodyBytes, &body); err != nil {
				sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
				return
			}
			answer = strings.TrimSpace(body.Answer)
			answeredBy = strings.TrimSpace(body.AnsweredBy)
		}
		if answer == "" {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing required string field: answer"})
			return
		}
		res := s.engine.RespondPrompt(promptID, answer, answeredBy)
		if !res.OK {
			if res.Reason == "not-found" {
				sendJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "Prompt not found"})
			} else {
				sendJSON(w, http.StatusConflict, map[string]any{"ok": false, "error": "Prompt already resolved", "prompt": res.Prompt})
			}
			return
		}
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "prompt": res.Prompt})
		return

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/prompts/"):
		rawID := strings.TrimPrefix(path, "/prompts/")
		if strings.Contains(rawID, "/") {
			sendJSON(w, http.StatusNotFound, map[string]any{"error": "Not found"})
			return
		}
		promptID, _ := url.PathUnescape(rawID)
		p := s.engine.GetPrompt(promptID)
		if p == nil {
			sendJSON(w, http.StatusNotFound, map[string]any{"error": "Prompt not found"})
			return
		}
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "prompt": p})
		return

	case r.Method == http.MethodPost && path == "/transcribe":
		s.handleTranscribe(w, r)
		return

	case r.Method == http.MethodGet && path == "/clips":
		filter := store.ClipListFilter{
			Agent:     q.Get("agent"),
			SessionID: q.Get("sessionId"),
			Host:      q.Get("host"),
			Project:   q.Get("project"),
			Query:     q.Get("q"),
		}
		if sp := q.Get("status"); types.IsValidClipStatus(sp) {
			filter.Statuses = []types.ClipStatus{types.ClipStatus(sp)}
		}
		if kp := q.Get("kind"); types.IsValidClipKind(kp) {
			filter.Kind = types.ClipKind(kp)
		}
		if lp := q.Get("limit"); lp != "" {
			if n, err := strconv.Atoi(lp); err == nil && n >= 0 {
				filter.Limit = n
				filter.HasLimit = true
			}
		}
		clips := s.engine.Store.List(filter)
		sendJSON(w, http.StatusOK, map[string]any{"clips": clips})
		return

	case (r.Method == http.MethodGet || r.Method == http.MethodHead) && strings.HasPrefix(path, "/clips/") && strings.HasSuffix(path, "/audio"):
		rawID := strings.TrimSuffix(strings.TrimPrefix(path, "/clips/"), "/audio")
		clipID, _ := url.PathUnescape(rawID)
		s.serveClipAudio(w, r, clipID)
		return

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/clips/"):
		rawID := strings.TrimPrefix(path, "/clips/")
		if strings.Contains(rawID, "/") {
			sendJSON(w, http.StatusNotFound, map[string]any{"error": "Not found"})
			return
		}
		clipID, _ := url.PathUnescape(rawID)
		clip := s.engine.Store.Get(clipID)
		if clip == nil {
			sendJSON(w, http.StatusNotFound, map[string]any{"error": "Clip not found"})
			return
		}
		sendJSON(w, http.StatusOK, map[string]any{"clip": clip})
		return

	case r.Method == http.MethodPost && path == "/playback/replay":
		var body struct {
			ClipID string `json:"clipId"`
		}
		if err := readJSONInto(r, maxBodyBytes, &body); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		clip := s.engine.Replay(body.ClipID)
		if clip == nil {
			sendJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "No clip available to replay"})
			return
		}
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "clip": clip})
		return

	case r.Method == http.MethodPost && path == "/playback/stop":
		stopped, cleared := s.engine.Stop()
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "stopped": stopped, "cleared": cleared})
		return

	case r.Method == http.MethodPost && path == "/playback/skip":
		skipped, clipID := s.engine.Skip()
		resp := map[string]any{"ok": true, "skipped": skipped}
		if clipID != "" {
			resp["clipId"] = clipID
		}
		sendJSON(w, http.StatusOK, resp)
		return

	case r.Method == http.MethodPost && path == "/playback/mute":
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "muted": s.engine.SetMuted(true)})
		return

	case r.Method == http.MethodPost && path == "/playback/unmute":
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "muted": s.engine.SetMuted(false)})
		return

	case r.Method == http.MethodPost && path == "/playback/mode":
		var body struct {
			Mode      string `json:"mode"`
			BlockID   string `json:"blockId"`
			ClearPane bool   `json:"clearPane"`
		}
		if err := readJSONInto(r, maxBodyBytes, &body); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if body.ClearPane && body.BlockID != "" {
			m, pm := s.engine.ClearPaneMode(body.BlockID)
			sendJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": m, "paneModes": pm})
			return
		}
		if !types.IsValidMode(body.Mode) {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid mode; expected 'off', 'on', or 'auto'"})
			return
		}
		m, pm := s.engine.SetMode(types.VoiceMode(body.Mode), body.BlockID)
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "mode": m, "paneModes": pm})
		return

	case r.Method == http.MethodPost && path == "/playback/catchup":
		queued, ids := s.engine.Catchup(true)
		sendJSON(w, http.StatusOK, map[string]any{"ok": true, "queued": queued, "clipIds": ids})
		return

	case r.Method == http.MethodPost && path == "/shutdown":
		sendJSON(w, http.StatusOK, map[string]any{"ok": true})
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_ = s.Stop(ctx)
			s.engine.Shutdown(ctx)
			if s.onShutdown != nil {
				s.onShutdown()
			}
		}()
		return
	}

	sendJSON(w, http.StatusNotFound, map[string]any{"error": "Not found"})
}

func (s *Server) handleTranscribe(w http.ResponseWriter, r *http.Request) {
	ct := strings.ToLower(r.Header.Get("Content-Type"))
	q := r.URL.Query()
	var audioBytes []byte
	var opts types.TranscribeOptions

	if strings.Contains(ct, "application/json") {
		var body struct {
			AudioBase64   string `json:"audioBase64"`
			MimeType      string `json:"mimeType"`
			Filename      string `json:"filename"`
			Language      string `json:"language"`
			Prompt        string `json:"prompt"`
			ReplyToClipID string `json:"replyToClipId"`
			BlockID       string `json:"blockId"`
			SessionID     string `json:"sessionId"`
		}
		if err := readJSONInto(r, maxAudioJSONBytes, &body); err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if strings.TrimSpace(body.AudioBase64) == "" {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing required string field: audioBase64"})
			return
		}
		decoded, err := base64.StdEncoding.DecodeString(body.AudioBase64)
		if err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Invalid base64 audio"})
			return
		}
		audioBytes = decoded
		opts = types.TranscribeOptions{
			MimeType:      body.MimeType,
			Filename:      body.Filename,
			Language:      body.Language,
			Prompt:        body.Prompt,
			ReplyToClipID: body.ReplyToClipID,
			BlockID:       body.BlockID,
			SessionID:     body.SessionID,
		}
	} else {
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxAudioBodyBytes+1))
		if err != nil {
			sendJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if len(raw) > maxAudioBodyBytes {
			sendJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "Audio payload exceeds 15 MB limit"})
			return
		}
		audioBytes = raw
		mime := strings.TrimSpace(strings.Split(ct, ";")[0])
		if mime == "" {
			mime = "audio/wav"
		}
		opts = types.TranscribeOptions{
			MimeType:      mime,
			Filename:      q.Get("filename"),
			Language:      q.Get("language"),
			Prompt:        q.Get("prompt"),
			ReplyToClipID: q.Get("replyToClipId"),
			BlockID:       q.Get("blockId"),
			SessionID:     q.Get("sessionId"),
		}
	}

	if len(audioBytes) == 0 {
		sendJSON(w, http.StatusBadRequest, map[string]any{"error": "Empty audio payload"})
		return
	}
	if len(audioBytes) > maxAudioBodyBytes {
		sendJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "Audio payload exceeds 15 MB limit"})
		return
	}

	res, err := s.engine.Transcribe(r.Context(), audioBytes, opts)
	if err != nil {
		code := http.StatusInternalServerError
		lower := strings.ToLower(err.Error())
		if strings.Contains(lower, "not available") || strings.Contains(lower, "no available stt") {
			code = http.StatusServiceUnavailable
		}
		sendJSON(w, code, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	sendJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"text":             res.Text,
		"language":         res.Language,
		"durationMs":       res.DurationMs,
		"backend":          res.Backend,
		"repliedToBlockId": res.RepliedToBlockID,
	})
}

func (s *Server) serveClipAudio(w http.ResponseWriter, r *http.Request, clipID string) {
	clip := s.engine.Store.Get(clipID)
	if clip == nil || clip.AudioPath == "" {
		sendJSON(w, http.StatusNotFound, map[string]any{"error": "Clip audio not found"})
		return
	}
	f, err := os.Open(clip.AudioPath)
	if err != nil {
		sendJSON(w, http.StatusNotFound, map[string]any{"error": "Clip audio not found"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		sendJSON(w, http.StatusNotFound, map[string]any{"error": "Clip audio not found"})
		return
	}

	mime := clip.MimeType
	if mime == "" {
		mime = "audio/wav"
	}
	setCORS(w)
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	// http.ServeContent natively handles Range / 206 Partial Content / 416 / HEAD.
	http.ServeContent(w, r, st.Name(), st.ModTime(), f)
}

func (s *Server) handleSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		sendJSON(w, http.StatusInternalServerError, map[string]any{"error": "streaming unsupported"})
		return
	}

	setCORS(w)
	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	ctx, cancel := context.WithCancel(r.Context())
	s.sseMu.Lock()
	sseID := s.nextSSEID
	s.nextSSEID++
	s.sseCancels[sseID] = cancel
	s.sseMu.Unlock()
	defer func() {
		cancel()
		s.sseMu.Lock()
		delete(s.sseCancels, sseID)
		s.sseMu.Unlock()
	}()

	h := s.engine.Health(ctx)
	h.Port = s.boundPort
	snap := types.VoiceEvent{
		Type:      types.EventSnapshot,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Data: map[string]any{
			"health":         h,
			"pendingPrompts": s.engine.ListPrompts(PromptListFilter{Status: types.PromptPending}),
		},
	}
	if b, err := json.Marshal(snap); err == nil {
		_, _ = fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", b)
		flusher.Flush()
	}

	ch := make(chan types.VoiceEvent, 64)
	unsub := s.engine.OnEvent(func(ev types.VoiceEvent) {
		select {
		case ch <- ev:
		default:
		}
	})
	defer unsub()

	ticker := time.NewTicker(sseHeartbeat)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case ev := <-ch:
			if b, err := json.Marshal(ev); err == nil {
				if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, b); err != nil {
					return
				}
				flusher.Flush()
			}
		case <-ticker.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}
