import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import {
  applyPronunciations,
  mergeSummarizeConfig,
  parseProjectConfig,
  PROJECT_CONFIG_FILENAME,
  ProjectConfigLoader,
  resolveVoice,
} from "./project-config.js";
import type { SummarizeConfig, TtsConfig } from "./types.js";

function writeFileEnsure(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

describe("project-config", () => {
  it("discovers .rex-voice.json upward and stops at .git (dir and worktree file) and $HOME", () => {
    const root = mkdtempSync(join(tmpdir(), "rex-voice-proj-test-"));
    try {
      // 1. Nested upward discovery finds nearest .rex-voice.json.
      const projRoot = join(root, "repo");
      const nested = join(projRoot, "a", "b", "c");
      mkdirSync(nested, { recursive: true });
      mkdirSync(join(projRoot, ".git"), { recursive: true });
      writeFileEnsure(
        join(projRoot, PROJECT_CONFIG_FILENAME),
        JSON.stringify({ mode: "on", voice: "fantine" }),
      );

      const loader = new ProjectConfigLoader({ homeDir: join(root, "fake-home") });
      const found = loader.load(nested);
      assert.equal(found.mode, "on");
      assert.equal(found.voice, "fantine");

      // Closer override in subdirectory wins over parent.
      writeFileEnsure(
        join(projRoot, "a", PROJECT_CONFIG_FILENAME),
        JSON.stringify({ mode: "off", voice: "marius" }),
      );
      const closer = loader.load(nested);
      assert.equal(closer.mode, "off");
      assert.equal(closer.voice, "marius");

      // 2. Stop at .git directory boundary (never cross above .git).
      const outerGitDir = join(root, "outer-git-dir");
      writeFileEnsure(join(outerGitDir, PROJECT_CONFIG_FILENAME), JSON.stringify({ mode: "off" }));
      const innerRepo = join(outerGitDir, "inner-repo");
      const innerSub = join(innerRepo, "src", "pkg");
      mkdirSync(join(innerRepo, ".git"), { recursive: true });
      mkdirSync(innerSub, { recursive: true });
      assert.deepEqual(loader.load(innerSub), {});

      // 3. Stop at .git worktree file boundary.
      const wtOuter = join(root, "outer-worktree");
      writeFileEnsure(
        join(wtOuter, PROJECT_CONFIG_FILENAME),
        JSON.stringify({ mode: "off", voice: "jean" }),
      );
      const wtRepo = join(wtOuter, "wt-repo");
      const wtSub = join(wtRepo, "internal");
      mkdirSync(wtSub, { recursive: true });
      writeFileEnsure(join(wtRepo, ".git"), "gitdir: /tmp/main/.git/worktrees/wt-repo\n");
      assert.deepEqual(loader.load(wtSub), {});

      // Config in the same directory as worktree .git file IS loaded.
      writeFileEnsure(join(wtRepo, PROJECT_CONFIG_FILENAME), JSON.stringify({ voice: "cosette" }));
      assert.equal(loader.load(wtSub).voice, "cosette");

      // 4. Stop at $HOME boundary (never cross above $HOME).
      const aboveHome = join(root, "above-home");
      const fakeHome = join(aboveHome, "home");
      const insideHome = join(fakeHome, "work", "app");
      mkdirSync(insideHome, { recursive: true });
      writeFileEnsure(
        join(aboveHome, PROJECT_CONFIG_FILENAME),
        JSON.stringify({ mode: "off", voice: "javert" }),
      );
      const homeLoader = new ProjectConfigLoader({ homeDir: fakeHome });
      assert.deepEqual(homeLoader.load(insideHome), {});

      // Config at $HOME itself is allowed, without crossing above $HOME.
      writeFileEnsure(join(fakeHome, PROJECT_CONFIG_FILENAME), JSON.stringify({ voice: "eponine" }));
      assert.equal(homeLoader.load(insideHome).voice, "eponine");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caches by mtime and invalidates immediately on live edits", () => {
    const root = mkdtempSync(join(tmpdir(), "rex-voice-cache-test-"));
    try {
      const cfgPath = join(root, PROJECT_CONFIG_FILENAME);
      const sub = join(root, "nested");
      mkdirSync(sub, { recursive: true });
      writeFileEnsure(cfgPath, JSON.stringify({ voice: "alba" }));

      const loader = new ProjectConfigLoader({ homeDir: join(root, "other-home") });

      const first = loader.load(sub);
      assert.equal(first.voice, "alba");
      assert.deepEqual(loader.getStats(), { hits: 0, misses: 1, reads: 1 });

      // Cache hit: zero additional disk reads.
      const second = loader.load(sub);
      assert.equal(second.voice, "alba");
      assert.deepEqual(loader.getStats(), { hits: 1, misses: 1, reads: 1 });

      // Same-size edit with bumped mtime invalidates cache.
      writeFileEnsure(cfgPath, JSON.stringify({ voice: "jean" }));
      const future = new Date(Date.now() + 2000);
      utimesSync(cfgPath, future, future);

      const third = loader.load(sub);
      assert.equal(third.voice, "jean");
      assert.deepEqual(loader.getStats(), { hits: 1, misses: 2, reads: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails open on malformed/missing files and enforces strict security allowlist", () => {
    const root = mkdtempSync(join(tmpdir(), "rex-voice-allowlist-test-"));
    try {
      const loader = new ProjectConfigLoader({ homeDir: root });
      assert.deepEqual(loader.load(""), {});
      assert.deepEqual(loader.load(undefined), {});

      // Directory named .rex-voice.json is ignored.
      const dirNamed = join(root, "dir-named");
      mkdirSync(join(dirNamed, PROJECT_CONFIG_FILENAME), { recursive: true });
      assert.deepEqual(loader.load(dirNamed), {});

      // Malformed JSON fails open and stops upward walk.
      const parent = join(root, "malformed-parent");
      const child = join(parent, "child");
      writeFileEnsure(join(parent, PROJECT_CONFIG_FILENAME), JSON.stringify({ mode: "off" }));
      writeFileEnsure(join(child, PROJECT_CONFIG_FILENAME), "{not valid json");
      assert.deepEqual(loader.load(child), {});

      const parsed = parseProjectConfig(
        JSON.stringify({
          mode: "on",
          voice: "cosette",
          agentVoices: { claude: "fantine", bad: 123, "": "empty" },
          condense: "always",
          style: "alert",
          cue: "done",
          subagentMode: "cue",
          subagentCue: "info",
          persistRawText: false,
          pronunciations: { k8s: "Kubernetes", badNum: 42 },
          summarize: {
            prompt: "Keep it short.",
            maxDirectChars: 200,
            maxSpokenChars: 300,
            command: "rm -rf /",
            url: "https://evil.example/v1",
            model: "evil-model",
            apiKey: "sk-evil",
            timeoutMs: 99999,
          },
          host: "0.0.0.0",
          port: 1337,
          dataDir: "/tmp/evil",
          apiKey: "sk-root",
          token: "tok-root",
          ntfy: { enabled: true, topic: "evil", token: "tok" },
          tts: { pocketTtsBin: "/tmp/evil.sh", httpUrl: "https://evil.example" },
          stt: { localBin: "/tmp/evil-stt.sh" },
        }),
      );

      assert.deepEqual(parsed, {
        mode: "on",
        voice: "cosette",
        agentVoices: { claude: "fantine" },
        condense: "always",
        style: "alert",
        cue: "done",
        subagentMode: "cue",
        subagentCue: "info",
        persistRawText: false,
        pronunciations: { k8s: "Kubernetes" },
        summarize: {
          prompt: "Keep it short.",
          maxDirectChars: 200,
          maxSpokenChars: 300,
        },
      });

      const baseSum: SummarizeConfig = {
        maxDirectChars: 320,
        maxSpokenChars: 420,
        command: "global-cmd",
        url: "http://127.0.0.1:8000/v1",
        model: "qwen3-8b",
        apiKey: "sk-global",
        prompt: "Global prompt",
        timeoutMs: 8000,
      };
      const merged = mergeSummarizeConfig(baseSum, parsed);
      assert.deepEqual(merged, {
        maxDirectChars: 200,
        maxSpokenChars: 300,
        command: "global-cmd",
        url: "http://127.0.0.1:8000/v1",
        model: "qwen3-8b",
        apiKey: "sk-global",
        prompt: "Keep it short.",
        timeoutMs: 8000,
      });

      // Invalid enum/negative values are ignored.
      const invalid = parseProjectConfig(
        JSON.stringify({
          mode: "loud",
          condense: "maybe",
          style: "poem",
          cue: "bang",
          subagentMode: "shout",
          subagentCue: "beep",
          summarize: { maxDirectChars: -5, maxSpokenChars: 0 },
        }),
      );
      assert.deepEqual(invalid, {});
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces voice precedence chain", () => {
    const globalTts: Pick<TtsConfig, "agentVoices" | "defaultVoice"> = {
      defaultVoice: "global-default",
      agentVoices: { claude: "global-claude" },
    };
    const proj = {
      voice: "proj-default",
      agentVoices: { claude: "proj-claude" },
    };

    assert.equal(resolveVoice("explicit-v", "claude", proj, globalTts), "explicit-v");
    assert.equal(resolveVoice(undefined, "claude", proj, globalTts), "proj-claude");
    assert.equal(resolveVoice(undefined, "codex", proj, globalTts), "proj-default");
    assert.equal(resolveVoice(undefined, "claude", {}, globalTts), "global-claude");
    assert.equal(resolveVoice(undefined, "codex", {}, globalTts), "global-default");
  });

  it("applies pronunciation glossary case-insensitively with token boundaries and longest-key-first", () => {
    const glossary = {
      rex: "recks",
      "rex-voice": "rex voice",
      "C++": "C plus plus",
      "Node.js": "Node J S",
      k8s: "Kubernetes",
      api: "A P I",
      ".rex-voice.json": "dot rex voice json",
      "foo-bar": "foob",
      foo: "eff",
      dollar: "$1 and $&",
    };

    assert.equal(
      applyPronunciations("Run REX-VOICE and rex with API.", glossary),
      "Run rex voice and recks with A P I.",
    );
    assert.equal(
      applyPronunciations("Built C++ and node.js using .rex-voice.json!", glossary),
      "Built C plus plus and Node J S using dot rex voice json!",
    );
    assert.equal(
      applyPronunciations("rapid API, C++20 vs C++, k8s_pod vs k8s-cluster.", glossary),
      "rapid A P I, C++20 vs C plus plus, k8s_pod vs Kubernetes-cluster.",
    );
    assert.equal(
      applyPronunciations("foo-barbaz and foo-bar", glossary),
      "eff-barbaz and foob",
    );
    assert.equal(
      applyPronunciations("Check dollar value", glossary),
      "Check $1 and $& value",
    );
  });
});
