import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ClipRecord } from "../types.js";
import { escapeXml, formatItunesDuration, renderPodcastFeedXml } from "./feed.js";

describe("renderPodcastFeedXml", () => {
  it("escapes XML special characters and formats durations accurately", () => {
    assert.equal(escapeXml(`A & B <tag attr="x"> 'ok'`), "A &amp; B &lt;tag attr=&quot;x&quot;&gt; &apos;ok&apos;");
    assert.equal(formatItunesDuration(undefined), "00:00");
    assert.equal(formatItunesDuration(0), "00:00");
    assert.equal(formatItunesDuration(9_400), "00:09");
    assert.equal(formatItunesDuration(125_000), "02:05");
    assert.equal(formatItunesDuration(3_725_000), "01:02:05");
  });

  it("renders valid RSS 2.0 XML with iTunes tags, file lengths, escaping, and filters failed/audio-less clips", () => {
    const dir = mkdtempSync(join(tmpdir(), "rex-voice-feed-test-"));
    try {
      const audioPath = join(dir, "clip-1.wav");
      const payload = Buffer.alloc(1234, 0x42);
      writeFileSync(audioPath, payload);

      const clips: ClipRecord[] = [
        {
          id: "clip-1",
          createdAt: "2026-05-01T14:30:00.000Z",
          agent: "claude",
          cwd: "/Users/dev/projects/rex-voice",
          host: "macbook",
          title: `Build & Deploy <Prod> "v2" 'ok'`,
          text: "Build succeeded & tests are <green>.",
          rawText: "Full log: `npm test` passed > 99%.",
          durationMs: 65_000,
          audioPath,
          mimeType: "audio/wav",
          status: "unheard",
        },
        {
          id: "clip-2",
          createdAt: "2026-05-01T15:00:00.000Z",
          agent: "codex",
          cwd: "/Users/dev/projects/api-service",
          host: "macbook",
          text: "Refactored rate limiter.",
          durationMs: 3_661_000,
          audioPath: join(dir, "missing-file.wav"),
          mimeType: "audio/mpeg",
          status: "played",
        },
        {
          id: "clip-failed",
          createdAt: "2026-05-01T15:10:00.000Z",
          agent: "claude",
          host: "macbook",
          text: "Should be skipped because failed.",
          audioPath,
          mimeType: "audio/wav",
          status: "failed",
        },
        {
          id: "clip-no-audio",
          createdAt: "2026-05-01T15:20:00.000Z",
          agent: "pi",
          host: "macbook",
          text: "Should be skipped because no audioPath.",
          mimeType: "audio/wav",
          status: "queued",
        },
      ];

      const xml = renderPodcastFeedXml(clips, {
        baseUrl: "http://127.0.0.1:47821/",
        title: "Rex & Friends <Audio>",
        description: `Updates "live" from 'Rex'`,
        link: "http://127.0.0.1:47821/ui",
      });

      assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
      assert.ok(xml.includes('<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">'));
      assert.ok(xml.includes("<title>Rex &amp; Friends &lt;Audio&gt;</title>"));
      assert.ok(xml.includes("<description>Updates &quot;live&quot; from &apos;Rex&apos;</description>"));
      assert.ok(xml.includes("<link>http://127.0.0.1:47821/ui</link>"));

      // clip-1 checks
      assert.ok(xml.includes("<title>Build &amp; Deploy &lt;Prod&gt; &quot;v2&quot; &apos;ok&apos;</title>"));
      assert.ok(xml.includes('<guid isPermaLink="false">clip-1</guid>'));
      assert.ok(xml.includes("<pubDate>Fri, 01 May 2026 14:30:00 GMT</pubDate>"));
      assert.ok(xml.includes("Build succeeded &amp; tests are &lt;green&gt;."));
      assert.ok(xml.includes("Full log: `npm test` passed &gt; 99%."));
      assert.ok(
        xml.includes(
          '<enclosure url="http://127.0.0.1:47821/clips/clip-1/audio" length="1234" type="audio/wav"/>',
        ),
      );
      assert.ok(xml.includes("<itunes:duration>01:05</itunes:duration>"));

      // clip-2 checks (agent — project title fallback, missing file -> length 0, HH:MM:SS duration)
      assert.ok(xml.includes("<title>codex — api-service</title>"));
      assert.ok(xml.includes('<guid isPermaLink="false">clip-2</guid>'));
      assert.ok(
        xml.includes(
          '<enclosure url="http://127.0.0.1:47821/clips/clip-2/audio" length="0" type="audio/mpeg"/>',
        ),
      );
      assert.ok(xml.includes("<itunes:duration>01:01:01</itunes:duration>"));

      // Skipped clips must not appear
      assert.ok(!xml.includes("clip-failed"));
      assert.ok(!xml.includes("clip-no-audio"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
