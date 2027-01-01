package daemon

import (
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/enkelm/rex-voice/internal/condense"
	"github.com/enkelm/rex-voice/internal/types"
)

func EscapeXML(v string) string {
	var b strings.Builder
	b.Grow(len(v))
	for _, r := range v {
		if (r >= 0x00 && r <= 0x08) || r == 0x0B || r == 0x0C || (r >= 0x0E && r <= 0x1F) || r == 0x7F {
			continue
		}
		switch r {
		case '&':
			b.WriteString("&amp;")
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '"':
			b.WriteString("&quot;")
		case '\'':
			b.WriteString("&apos;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func FormatItunesDuration(durationMs *int) string {
	if durationMs == nil || *durationMs <= 0 {
		return "00:00"
	}
	totalSec := max(0, int(math.Round(float64(*durationMs)/1000.0)))
	h := totalSec / 3600
	m := (totalSec % 3600) / 60
	s := totalSec % 60
	if h > 0 {
		return fmt.Sprintf("%02d:%02d:%02d", h, m, s)
	}
	return fmt.Sprintf("%02d:%02d", m, s)
}

func RenderPodcastFeedXML(clips []types.ClipRecord, baseURL string) string {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	var items []string
	for _, c := range clips {
		if strings.TrimSpace(c.AudioPath) == "" || c.Status == types.StatusFailed {
			continue
		}
		title := strings.TrimSpace(c.Title)
		if title == "" {
			proj := condense.ProjectNameFromCwd(c.Cwd)
			agent := strings.TrimSpace(c.Agent)
			if agent != "" && proj != "" {
				title = agent + " — " + proj
			} else if snippet := strings.Join(strings.Fields(c.Text), " "); snippet != "" {
				runes := []rune(snippet)
				if len(runes) > 80 {
					title = strings.TrimSpace(string(runes[:79])) + "…"
				} else {
					title = snippet
				}
			} else if agent != "" {
				title = agent
			} else {
				title = c.ID
			}
		}

		spoken := strings.TrimSpace(c.Text)
		raw := strings.TrimSpace(c.RawText)
		desc := spoken
		if raw != "" && raw != spoken {
			runes := []rune(raw)
			excerpt := raw
			if len(runes) > 600 {
				excerpt = strings.TrimSpace(string(runes[:599])) + "…"
			}
			if spoken != "" {
				desc = spoken + "\n\n" + excerpt
			} else {
				desc = excerpt
			}
		}

		ts, err := time.Parse(time.RFC3339Nano, c.CreatedAt)
		if err != nil {
			ts, err = time.Parse(time.RFC3339, c.CreatedAt)
			if err != nil {
				ts = time.Unix(0, 0).UTC()
			}
		}
		pubDate := ts.UTC().Format(http.TimeFormat)

		var size int64
		if st, err := os.Stat(c.AudioPath); err == nil && !st.IsDir() {
			size = st.Size()
		}
		mimeType := strings.TrimSpace(c.MimeType)
		if mimeType == "" {
			mimeType = "audio/wav"
		}
		audioURL := base + "/clips/" + url.PathEscape(c.ID) + "/audio"

		item := strings.Join([]string{
			"    <item>",
			"      <title>" + EscapeXML(title) + "</title>",
			`      <guid isPermaLink="false">` + EscapeXML(c.ID) + "</guid>",
			"      <pubDate>" + EscapeXML(pubDate) + "</pubDate>",
			"      <description>" + EscapeXML(desc) + "</description>",
			fmt.Sprintf(`      <enclosure url="%s" length="%d" type="%s"/>`, EscapeXML(audioURL), size, EscapeXML(mimeType)),
			"      <itunes:duration>" + EscapeXML(FormatItunesDuration(c.DurationMs)) + "</itunes:duration>",
			"    </item>",
		}, "\n")
		items = append(items, item)
	}

	lines := []string{
		`<?xml version="1.0" encoding="UTF-8"?>`,
		`<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">`,
		"  <channel>",
		"    <title>Rex Voice</title>",
		"    <link>" + EscapeXML(base) + "</link>",
		"    <description>Spoken updates and briefings from Rex coding agents.</description>",
	}
	lines = append(lines, items...)
	lines = append(lines, "  </channel>", "</rss>", "")
	return strings.Join(lines, "\n")
}
