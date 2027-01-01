package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/enkelm/rex-voice/internal/types"
)

const maxSpokenTurns = 2000

type ClipListFilter struct {
	Limit     int
	HasLimit  bool
	Statuses  []types.ClipStatus
	Kind      types.ClipKind
	Agent     string
	SessionID string
	Host      string
	Project   string
	Query     string
}

type ClipPatch struct {
	Status     *types.ClipStatus
	Sink       *types.AudioSink
	NotifiedAt *string
	Error      *string
	DurationMs *int
	AudioPath  *string
}

type ClipStore struct {
	DataDir   string
	ClipsDir  string
	DBPath    string
	legacyLog string

	mu sync.Mutex
	db *sql.DB
}

func Open(dataDir string) (*ClipStore, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	clipsDir := filepath.Join(dataDir, "clips")
	if err := os.MkdirAll(clipsDir, 0o755); err != nil {
		return nil, err
	}

	dbPath := filepath.Join(dataDir, "clips.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	// Single connection eliminates SQLITE_BUSY contention inside the daemon process.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	s := &ClipStore{
		DataDir:   dataDir,
		ClipsDir:  clipsDir,
		DBPath:    dbPath,
		legacyLog: filepath.Join(dataDir, "clips.json"),
		db:        db,
	}

	if err := s.initSchema(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := s.migrateLegacyJSONIfEmpty(); err != nil {
		// Best-effort migration: never block startup if legacy JSON is corrupt.
		_ = err
	}
	return s, nil
}

func (s *ClipStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}
	err := s.db.Close()
	s.db = nil
	return err
}

func (s *ClipStore) initSchema() error {
	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA temp_store = MEMORY;",
		"PRAGMA foreign_keys = ON;",
	}
	for _, p := range pragmas {
		if _, err := s.db.Exec(p); err != nil {
			return fmt.Errorf("sqlite pragma %q: %w", p, err)
		}
	}

	const ddl = `
CREATE TABLE IF NOT EXISTS clips (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	id TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL,
	agent TEXT NOT NULL,
	session_id TEXT NOT NULL DEFAULT '',
	block_id TEXT NOT NULL DEFAULT '',
	cwd TEXT NOT NULL DEFAULT '',
	host TEXT NOT NULL DEFAULT '',
	voice TEXT NOT NULL DEFAULT '',
	backend TEXT NOT NULL DEFAULT '',
	text TEXT NOT NULL,
	raw_text TEXT NOT NULL DEFAULT '',
	duration_ms INTEGER,
	audio_path TEXT NOT NULL DEFAULT '',
	mime_type TEXT NOT NULL DEFAULT 'audio/wav',
	status TEXT NOT NULL,
	sink TEXT NOT NULL DEFAULT '',
	turn_key TEXT NOT NULL DEFAULT '',
	source TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'speech',
	title TEXT NOT NULL DEFAULT '',
	replace_key TEXT NOT NULL DEFAULT '',
	priority TEXT NOT NULL DEFAULT 'normal',
	notified_at TEXT NOT NULL DEFAULT '',
	error TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_clips_status_seq ON clips(status, seq DESC);
CREATE INDEX IF NOT EXISTS idx_clips_agent_seq ON clips(agent, seq DESC);
CREATE INDEX IF NOT EXISTS idx_clips_session_seq ON clips(session_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_clips_kind_seq ON clips(kind, seq DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS clips_fts USING fts5(
	text,
	raw_text,
	agent,
	host,
	cwd,
	voice,
	sink,
	title,
	content='clips',
	content_rowid='seq'
);

CREATE TRIGGER IF NOT EXISTS clips_ai AFTER INSERT ON clips BEGIN
	INSERT INTO clips_fts(rowid, text, raw_text, agent, host, cwd, voice, sink, title)
	VALUES (new.seq, new.text, new.raw_text, new.agent, new.host, new.cwd, new.voice, new.sink, new.title);
END;

CREATE TRIGGER IF NOT EXISTS clips_ad AFTER DELETE ON clips BEGIN
	INSERT INTO clips_fts(clips_fts, rowid, text, raw_text, agent, host, cwd, voice, sink, title)
	VALUES ('delete', old.seq, old.text, old.raw_text, old.agent, old.host, old.cwd, old.voice, old.sink, old.title);
END;

CREATE TRIGGER IF NOT EXISTS clips_au AFTER UPDATE ON clips BEGIN
	INSERT INTO clips_fts(clips_fts, rowid, text, raw_text, agent, host, cwd, voice, sink, title)
	VALUES ('delete', old.seq, old.text, old.raw_text, old.agent, old.host, old.cwd, old.voice, old.sink, old.title);
	INSERT INTO clips_fts(rowid, text, raw_text, agent, host, cwd, voice, sink, title)
	VALUES (new.seq, new.text, new.raw_text, new.agent, new.host, new.cwd, new.voice, new.sink, new.title);
END;

CREATE TABLE IF NOT EXISTS spoken_turns (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	turn_key TEXT NOT NULL UNIQUE,
	clip_id TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
`
	if _, err := s.db.Exec(ddl); err != nil {
		return fmt.Errorf("sqlite schema: %w", err)
	}
	return nil
}

type legacyJSONStore struct {
	Version     int                `json:"version"`
	Clips       []types.ClipRecord `json:"clips"`
	SpokenTurns map[string]string  `json:"spokenTurns"`
}

func (s *ClipStore) migrateLegacyJSONIfEmpty() error {
	var count int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM clips").Scan(&count); err != nil || count > 0 {
		return err
	}
	raw, err := os.ReadFile(s.legacyLog)
	if err != nil {
		return nil
	}
	var legacy legacyJSONStore
	if err := json.Unmarshal(raw, &legacy); err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	// Legacy clips.json stores newest first; insert oldest first so seq DESC preserves newest first.
	for i := len(legacy.Clips) - 1; i >= 0; i-- {
		c := legacy.Clips[i]
		if c.ID == "" {
			continue
		}
		if _, err := insertClipTx(tx, c); err != nil {
			return err
		}
	}
	now := time.Now().UnixMilli()
	for turnKey, clipID := range legacy.SpokenTurns {
		if turnKey == "" {
			continue
		}
		_, _ = tx.Exec(
			`INSERT OR REPLACE INTO spoken_turns(turn_key, clip_id, created_at) VALUES (?, ?, ?)`,
			turnKey, clipID, now,
		)
	}
	return tx.Commit()
}

func (s *ClipStore) ClipAudioPath(id, ext string) string {
	if ext == "" {
		ext = "wav"
	}
	_ = os.MkdirAll(s.ClipsDir, 0o755)
	return filepath.Join(s.ClipsDir, id+"."+ext)
}

func insertClipTx(execer interface {
	Exec(query string, args ...any) (sql.Result, error)
}, clip types.ClipRecord) (sql.Result, error) {
	kind := clip.Kind
	if kind == "" {
		kind = types.KindSpeech
	}
	mime := clip.MimeType
	if mime == "" {
		mime = "audio/wav"
	}
	priority := clip.Priority
	if priority == "" {
		priority = types.PriorityNormal
	}
	var dur any
	if clip.DurationMs != nil {
		dur = *clip.DurationMs
	}
	return execer.Exec(`
INSERT INTO clips (
	id, created_at, agent, session_id, block_id, cwd, host, voice, backend,
	text, raw_text, duration_ms, audio_path, mime_type, status, sink,
	turn_key, source, kind, title, replace_key, priority, notified_at, error
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	created_at=excluded.created_at,
	agent=excluded.agent,
	session_id=excluded.session_id,
	block_id=excluded.block_id,
	cwd=excluded.cwd,
	host=excluded.host,
	voice=excluded.voice,
	backend=excluded.backend,
	text=excluded.text,
	raw_text=excluded.raw_text,
	duration_ms=excluded.duration_ms,
	audio_path=excluded.audio_path,
	mime_type=excluded.mime_type,
	status=excluded.status,
	sink=excluded.sink,
	turn_key=excluded.turn_key,
	source=excluded.source,
	kind=excluded.kind,
	title=excluded.title,
	replace_key=excluded.replace_key,
	priority=excluded.priority,
	notified_at=excluded.notified_at,
	error=excluded.error
`,
		clip.ID, clip.CreatedAt, clip.Agent, clip.SessionID, clip.BlockID, clip.Cwd, clip.Host,
		clip.Voice, string(clip.Backend), clip.Text, clip.RawText, dur, clip.AudioPath, mime,
		string(clip.Status), string(clip.Sink), clip.TurnKey, string(clip.Source), string(kind),
		clip.Title, clip.ReplaceKey, string(priority), clip.NotifiedAt, clip.Error,
	)
}

func (s *ClipStore) Add(clip types.ClipRecord) (types.ClipRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return types.ClipRecord{}, errors.New("clip store closed")
	}
	if clip.Kind == "" {
		clip.Kind = types.KindSpeech
	}
	if clip.MimeType == "" {
		clip.MimeType = "audio/wav"
	}
	if clip.Priority == "" {
		clip.Priority = types.PriorityNormal
	}
	if _, err := insertClipTx(s.db, clip); err != nil {
		return types.ClipRecord{}, err
	}
	return clip, nil
}

func (s *ClipStore) Update(id string, patch ClipPatch) (*types.ClipRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil, errors.New("clip store closed")
	}

	sets := make([]string, 0, 6)
	args := make([]any, 0, 7)

	if patch.Status != nil {
		sets = append(sets, "status = ?")
		args = append(args, string(*patch.Status))
	}
	if patch.Sink != nil {
		sets = append(sets, "sink = ?")
		args = append(args, string(*patch.Sink))
	}
	if patch.NotifiedAt != nil {
		sets = append(sets, "notified_at = ?")
		args = append(args, *patch.NotifiedAt)
	}
	if patch.Error != nil {
		sets = append(sets, "error = ?")
		args = append(args, *patch.Error)
	}
	if patch.DurationMs != nil {
		sets = append(sets, "duration_ms = ?")
		args = append(args, *patch.DurationMs)
	}
	if patch.AudioPath != nil {
		sets = append(sets, "audio_path = ?")
		args = append(args, *patch.AudioPath)
	}

	if len(sets) > 0 {
		args = append(args, id)
		res, err := s.db.Exec("UPDATE clips SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, nil
		}
	}
	return s.getLocked(id)
}

func scanClip(scanner interface{ Scan(dest ...any) error }) (types.ClipRecord, error) {
	var c types.ClipRecord
	var backend, status, sink, source, kind, priority string
	var dur sql.NullInt64

	err := scanner.Scan(
		&c.ID, &c.CreatedAt, &c.Agent, &c.SessionID, &c.BlockID, &c.Cwd, &c.Host,
		&c.Voice, &backend, &c.Text, &c.RawText, &dur, &c.AudioPath, &c.MimeType,
		&status, &sink, &c.TurnKey, &source, &kind, &c.Title, &c.ReplaceKey,
		&priority, &c.NotifiedAt, &c.Error,
	)
	if err != nil {
		return types.ClipRecord{}, err
	}
	c.Backend = types.TtsBackendName(backend)
	c.Status = types.ClipStatus(status)
	c.Sink = types.AudioSink(sink)
	c.Source = types.SpeakSource(source)
	c.Kind = types.ClipKind(kind)
	c.Priority = types.SpeakPriority(priority)
	if dur.Valid {
		v := int(dur.Int64)
		c.DurationMs = &v
	}
	return c, nil
}

const selectClipCols = `
SELECT c.id, c.created_at, c.agent, c.session_id, c.block_id, c.cwd, c.host,
       c.voice, c.backend, c.text, c.raw_text, c.duration_ms, c.audio_path, c.mime_type,
       c.status, c.sink, c.turn_key, c.source, c.kind, c.title, c.replace_key,
       c.priority, c.notified_at, c.error
`

func (s *ClipStore) getLocked(id string) (*types.ClipRecord, error) {
	if s.db == nil {
		return nil, nil
	}
	row := s.db.QueryRow(selectClipCols+"FROM clips c WHERE c.id = ?", id)
	c, err := scanClip(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *ClipStore) Get(id string) *types.ClipRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, _ := s.getLocked(id)
	return c
}

func (s *ClipStore) Latest() *types.ClipRecord {
	clips := s.List(ClipListFilter{Limit: 1, HasLimit: true})
	if len(clips) == 0 {
		return nil
	}
	return &clips[0]
}

func (s *ClipStore) CountByStatus(status types.ClipStatus) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return 0
	}
	var n int
	_ = s.db.QueryRow("SELECT COUNT(*) FROM clips WHERE status = ?", string(status)).Scan(&n)
	return n
}

func buildFtsQuery(q string) string {
	fields := strings.Fields(q)
	if len(fields) == 0 {
		return ""
	}
	quoted := make([]string, 0, len(fields))
	for _, f := range fields {
		clean := strings.ReplaceAll(f, `"`, `""`)
		quoted = append(quoted, `"`+clean+`"*`)
	}
	return strings.Join(quoted, " ")
}

func (s *ClipStore) List(filter ClipListFilter) []types.ClipRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return []types.ClipRecord{}
	}

	if filter.HasLimit && filter.Limit == 0 {
		return []types.ClipRecord{}
	}

	var where []string
	var args []any

	if len(filter.Statuses) > 0 {
		placeholders := make([]string, len(filter.Statuses))
		for i, st := range filter.Statuses {
			placeholders[i] = "?"
			args = append(args, string(st))
		}
		where = append(where, "c.status IN ("+strings.Join(placeholders, ",")+")")
	}
	if filter.Kind != "" {
		where = append(where, "c.kind = ?")
		args = append(args, string(filter.Kind))
	}
	if filter.Agent != "" {
		where = append(where, "c.agent = ?")
		args = append(args, filter.Agent)
	}
	if filter.SessionID != "" {
		where = append(where, "c.session_id = ?")
		args = append(args, filter.SessionID)
	}

	// Host and project need normalized matching (strip .local / basename(cwd)).
	needPostFilter := strings.TrimSpace(filter.Host) != "" || strings.TrimSpace(filter.Project) != ""

	trimmedQuery := strings.TrimSpace(filter.Query)
	from := "FROM clips c"
	if trimmedQuery != "" {
		ftsExpr := buildFtsQuery(trimmedQuery)
		// Combine FTS5 with substring fallback when punctuation or short fragments occur.
		likePat := "%" + strings.ToLower(trimmedQuery) + "%"
		where = append(where, `(
			c.seq IN (SELECT rowid FROM clips_fts WHERE clips_fts MATCH ?)
			OR lower(c.text) LIKE ?
			OR lower(c.raw_text) LIKE ?
			OR lower(c.agent) LIKE ?
			OR lower(c.host) LIKE ?
			OR lower(c.cwd) LIKE ?
			OR lower(c.voice) LIKE ?
			OR lower(c.sink) LIKE ?
			OR lower(c.title) LIKE ?
		)`)
		args = append(args, ftsExpr, likePat, likePat, likePat, likePat, likePat, likePat, likePat, likePat)
	}

	sqlQuery := selectClipCols + from
	if len(where) > 0 {
		sqlQuery += " WHERE " + strings.Join(where, " AND ")
	}
	sqlQuery += " ORDER BY c.seq DESC"
	if filter.HasLimit && filter.Limit > 0 && !needPostFilter {
		sqlQuery += " LIMIT ?"
		args = append(args, filter.Limit)
	}

	rows, err := s.db.Query(sqlQuery, args...)
	if err != nil {
		return []types.ClipRecord{}
	}
	defer rows.Close()

	wantHost := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(filter.Host)), ".local")
	wantProject := strings.ToLower(strings.TrimSpace(filter.Project))

	result := make([]types.ClipRecord, 0)
	for rows.Next() {
		c, err := scanClip(rows)
		if err != nil {
			continue
		}
		if wantHost != "" {
			clipHost := strings.TrimSuffix(strings.ToLower(c.Host), ".local")
			if clipHost != wantHost {
				continue
			}
		}
		if wantProject != "" {
			proj := projectBasename(c.Cwd)
			if strings.ToLower(proj) != wantProject {
				continue
			}
		}
		result = append(result, c)
		if filter.HasLimit && filter.Limit >= 0 && len(result) >= filter.Limit {
			break
		}
	}
	return result
}

func projectBasename(cwd string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(cwd), `/\`)
	if trimmed == "" {
		return ""
	}
	name := filepath.Base(strings.ReplaceAll(trimmed, `\`, "/"))
	if name == "." || name == "/" {
		return ""
	}
	return name
}

func (s *ClipStore) MarkTurnSpoken(turnKey, clipID string) {
	if turnKey == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return
	}
	_, _ = s.db.Exec(
		`INSERT INTO spoken_turns(turn_key, clip_id, created_at) VALUES (?, ?, ?)
		 ON CONFLICT(turn_key) DO UPDATE SET clip_id=excluded.clip_id, created_at=excluded.created_at`,
		turnKey, clipID, time.Now().UnixMilli(),
	)
	_, _ = s.db.Exec(`
		DELETE FROM spoken_turns WHERE seq NOT IN (
			SELECT seq FROM spoken_turns ORDER BY seq DESC LIMIT ?
		)`, maxSpokenTurns)
}

func (s *ClipStore) HasTurnSpoken(turnKey string) bool {
	if turnKey == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return false
	}
	var exists int
	err := s.db.QueryRow("SELECT 1 FROM spoken_turns WHERE turn_key = ? LIMIT 1", turnKey).Scan(&exists)
	return err == nil
}

func (s *ClipStore) GetTurnClipID(turnKey string) string {
	if turnKey == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return ""
	}
	var clipID string
	_ = s.db.QueryRow("SELECT clip_id FROM spoken_turns WHERE turn_key = ? LIMIT 1", turnKey).Scan(&clipID)
	return clipID
}

func (s *ClipStore) Prune(maxClips int) []types.ClipRecord {
	if maxClips < 0 {
		maxClips = 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.db == nil {
		return nil
	}

	rows, err := s.db.Query(
		selectClipCols+"FROM clips c WHERE c.seq NOT IN (SELECT seq FROM clips ORDER BY seq DESC LIMIT ?) ORDER BY c.seq DESC",
		maxClips,
	)
	if err != nil {
		return nil
	}
	var removed []types.ClipRecord
	for rows.Next() {
		if c, err := scanClip(rows); err == nil {
			removed = append(removed, c)
		}
	}
	_ = rows.Close()
	if len(removed) == 0 {
		return nil
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil
	}
	for _, c := range removed {
		_, _ = tx.Exec("DELETE FROM clips WHERE id = ?", c.ID)
		_, _ = tx.Exec("DELETE FROM spoken_turns WHERE clip_id = ?", c.ID)
		if c.AudioPath != "" {
			_ = os.Remove(c.AudioPath)
		}
	}
	_ = tx.Commit()
	return removed
}
