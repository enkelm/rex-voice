package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/enkelm/rex-voice/internal/types"
)

func TestSQLiteClipStoreCRUDAndFTS(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(dir)
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer func() { _ = s.Close() }()

	_, err = s.Add(types.ClipRecord{
		ID:        "c1",
		CreatedAt: "2026-12-28T10:00:00Z",
		Agent:     "claude",
		Cwd:       "/Users/me/projects/rex-voice",
		Host:      "mac.local",
		Text:      "First build succeeded with zero warnings",
		Status:    types.StatusUnheard,
		Kind:      types.KindSpeech,
	})
	if err != nil {
		t.Fatalf("Add c1: %v", err)
	}

	_, err = s.Add(types.ClipRecord{
		ID:        "c2",
		CreatedAt: "2026-12-28T10:01:00Z",
		Agent:     "codex",
		Cwd:       "/Users/me/projects/api",
		Host:      "mac",
		Text:      "Database migration finished cleanly",
		Status:    types.StatusPlayed,
		Kind:      types.KindBriefing,
	})
	if err != nil {
		t.Fatalf("Add c2: %v", err)
	}

	// Newest first
	all := s.List(ClipListFilter{})
	if len(all) != 2 || all[0].ID != "c2" || all[1].ID != "c1" {
		t.Fatalf("expected [c2, c1], got %+v", all)
	}

	// CountByStatus
	if got := s.CountByStatus(types.StatusUnheard); got != 1 {
		t.Fatalf("expected 1 unheard, got %d", got)
	}

	// FTS search
	found := s.List(ClipListFilter{Query: "migration"})
	if len(found) != 1 || found[0].ID != "c2" {
		t.Fatalf("expected FTS hit c2, got %+v", found)
	}

	// Project filter
	byProj := s.List(ClipListFilter{Project: "rex-voice"})
	if len(byProj) != 1 || byProj[0].ID != "c1" {
		t.Fatalf("expected project hit c1, got %+v", byProj)
	}

	// Host filter strips .local
	byHost := s.List(ClipListFilter{Host: "mac"})
	if len(byHost) != 2 {
		t.Fatalf("expected 2 host hits, got %d", len(byHost))
	}

	// Update status
	st := types.StatusPlayed
	updated, err := s.Update("c1", ClipPatch{Status: &st})
	if err != nil || updated == nil || updated.Status != types.StatusPlayed {
		t.Fatalf("Update failed: %+v %v", updated, err)
	}
	if got := s.CountByStatus(types.StatusUnheard); got != 0 {
		t.Fatalf("expected 0 unheard after update, got %d", got)
	}

	// Turn dedup + Prune
	audioPath := s.ClipAudioPath("c1", "wav")
	if err := os.WriteFile(audioPath, []byte("RIFF"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, _ = s.Update("c1", ClipPatch{AudioPath: &audioPath})
	s.MarkTurnSpoken("turn-1", "c1")
	if !s.HasTurnSpoken("turn-1") || s.GetTurnClipID("turn-1") != "c1" {
		t.Fatalf("expected turn-1 spoken")
	}

	removed := s.Prune(1)
	if len(removed) != 1 || removed[0].ID != "c1" {
		t.Fatalf("expected c1 pruned, got %+v", removed)
	}
	if _, err := os.Stat(audioPath); !os.IsNotExist(err) {
		t.Fatalf("expected pruned audio file removed")
	}
	if s.HasTurnSpoken("turn-1") {
		t.Fatalf("expected turn-1 cleaned up on prune")
	}
}

func TestLegacyJSONMigration(t *testing.T) {
	dir := t.TempDir()
	legacy := map[string]any{
		"version": 1,
		"clips": []map[string]any{
			{"id": "newest", "createdAt": "2026-12-28T11:00:00Z", "agent": "claude", "host": "h", "text": "second", "status": "played"},
			{"id": "oldest", "createdAt": "2026-12-28T10:00:00Z", "agent": "claude", "host": "h", "text": "first", "status": "unheard"},
		},
		"spokenTurns": map[string]string{"tk-1": "oldest"},
	}
	raw, _ := json.Marshal(legacy)
	if err := os.WriteFile(filepath.Join(dir, "clips.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	s, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()

	clips := s.List(ClipListFilter{})
	if len(clips) != 2 || clips[0].ID != "newest" || clips[1].ID != "oldest" {
		t.Fatalf("unexpected migrated order: %+v", clips)
	}
	if !s.HasTurnSpoken("tk-1") {
		t.Fatalf("expected migrated spoken turn")
	}
}
