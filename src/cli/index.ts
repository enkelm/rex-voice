#!/usr/bin/env node
import { existsSync } from "node:fs";
import { defaultConfig, defaultConfigPath, loadConfig, saveConfig } from "../config.js";
import { VoiceDaemonClient } from "../daemon/client.js";
import { VoiceDaemonEngine } from "../daemon/engine.js";
import { VoiceHttpServer } from "../daemon/server.js";
import { runStopHook, type StopHookKind } from "../hooks/stop-hook.js";
import { VoiceMcpServer } from "../mcp/server.js";
import { ClipStore } from "../store/clip-store.js";
import type { ClipStatus, VoiceMode } from "../types.js";
import { createRuntimeAdapters } from "./runtime-adapters.js";
import { runVoiceTui } from "./tui.js";

const VERSION = "0.1.0";
const VALID_MODES = new Set<VoiceMode>(["off", "on", "auto"]);
const VALID_HOOK_KINDS = new Set<StopHookKind>([
  "agy-stop",
  "claude-stop",
  "codex-stop",
  "pi-stop",
]);

function printHelp(): void {
  console.log(`rex-voice v${VERSION} — local voice output daemon, MCP server, and replayable clip archive

Usage:
  rex-voice say <text...> [--agent <name>] [--voice <name>] [--high] [--no-play] [--force] [--json]
  rex-voice replay [clipId]
  rex-voice stop | skip | mute | unmute | catchup
  rex-voice mode <off|on|auto> [--pane [blockId]]
  rex-voice ls [--limit <n>] [--status <status>] [--agent <name>] [--json]
  rex-voice status [--json]
  rex-voice ui
  rex-voice mcp
  rex-voice hook <agy-stop|claude-stop|codex-stop|pi-stop>
  rex-voice daemon <run|start|stop|status>
  rex-voice config [show|path|init|set-ntfy <topic> [--server <url>] [--token <tok>]|set-mode <off|on|auto>|set-summarizer <url> --model <model> [--api-key <key>] [--timeout <ms>]|clear-summarizer]
  rex-voice setup
`);
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function positionalArgs(args: string[], flagsWithValues: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (flagsWithValues.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("--")) continue;
    out.push(token);
  }
  return out;
}

async function runDaemonForeground(): Promise<void> {
  const configPath = defaultConfigPath();
  const config = loadConfig(configPath);
  const store = new ClipStore(config.dataDir);
  const adapters = createRuntimeAdapters(config);
  const engine = new VoiceDaemonEngine({
    config,
    configPath,
    store,
    tts: adapters.tts,
    player: adapters.player,
    rexProbe: adapters.rexProbe,
    presenceProbe: adapters.presenceProbe,
    notifier: adapters.notifier,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.stop();
    await engine.shutdown();
  };

  const server = new VoiceHttpServer(engine, {
    host: config.host,
    port: config.port,
    onShutdown: () => {
      process.exit(0);
    },
  });

  await server.start();

  const onSignal = () => {
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // Keep process alive until stopped via signal or POST /shutdown.
  console.error(`rex-voice daemon listening on ${server.baseUrl} (pid ${process.pid})`);
}

function printSetupGuide(): void {
  const configPath = defaultConfigPath();
  const hasConfig = existsSync(configPath);
  const binCmd = "rex-voice";

  console.log(`rex-voice setup guide
=====================
Config file: ${configPath} (${hasConfig ? "exists" : "not created yet — run 'rex-voice config init'"})

1. Antigravity Stop hook (~/.dotfiles/agents/antigravity/hooks.json):
   Add under "rex-voice":
   {
     "Stop": [
       { "type": "command", "command": "${binCmd} hook agy-stop", "timeout": 10 }
     ]
   }

2. Claude Code Stop hook (~/.claude/settings.json):
   Add to hooks.Stop:
   {
     "hooks": [
       { "type": "command", "command": "${binCmd} hook claude-stop", "timeout": 10 }
     ]
   }

3. Codex Stop hook (~/.codex/hooks.json):
   Add to hooks.Stop:
   {
     "hooks": [
       { "type": "command", "command": "${binCmd} hook codex-stop", "timeout": 10 }
     ]
   }

4. MCP server registration:
   {
     "command": "${binCmd}",
     "args": ["mcp"]
   }

5. Start daemon & open Voice Inbox TUI:
   ${binCmd} daemon start
   ${binCmd} ui
`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (!command || command === "-h" || command === "--help" || command === "help") {
    printHelp();
    return;
  }

  if (command === "-v" || command === "--version") {
    console.log(VERSION);
    return;
  }

  // Stop hooks must ALWAYS exit 0 regardless of arguments or errors.
  if (command === "hook") {
    const kind = rest[0] as StopHookKind | undefined;
    if (kind && VALID_HOOK_KINDS.has(kind)) {
      await runStopHook(kind);
    }
    process.exitCode = 0;
    return;
  }

  const config = loadConfig();
  const client = new VoiceDaemonClient(config);

  switch (command) {
    case "daemon": {
      const sub = rest[0] ?? "status";
      if (sub === "run") {
        await runDaemonForeground();
        return;
      }
      if (sub === "start") {
        const ok = await client.ensureDaemon();
        if (!ok) {
          console.error("Failed to start rex-voice daemon");
          process.exitCode = 1;
          return;
        }
        const h = await client.health();
        console.log(
          h
            ? `rex-voice daemon running on ${client.baseUrl} (pid ${h.pid}, mode ${h.mode})`
            : `rex-voice daemon started on ${client.baseUrl}`,
        );
        return;
      }
      if (sub === "stop") {
        try {
          await client.shutdown();
          console.log("rex-voice daemon stopped");
        } catch {
          console.log("rex-voice daemon is not running");
        }
        return;
      }
      if (sub === "status") {
        const h = await client.health();
        if (!h) {
          console.log("rex-voice daemon: stopped");
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(h, null, 2));
        return;
      }
      console.error(`Unknown daemon subcommand: ${sub}`);
      process.exitCode = 1;
      return;
    }

    case "mcp": {
      const server = new VoiceMcpServer({ daemon: client });
      server.start();
      process.stdin.resume();
      return;
    }

    case "say": {
      const valueFlags = new Set(["--agent", "--voice"]);
      const words = positionalArgs(rest, valueFlags);
      const text = words.join(" ").trim();
      if (!text) {
        console.error("Usage: rex-voice say <text...> [--agent <name>] [--voice <name>] [--high] [--no-autoplay] [--force]");
        process.exitCode = 1;
        return;
      }
      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }
      const res = await client.speak({
        text,
        agent: getFlagValue(rest, "--agent") ?? "cli",
        voice: getFlagValue(rest, "--voice"),
        priority: hasFlag(rest, "--high") ? "high" : "normal",
        autoplay: !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play"),
        forceSpeak: hasFlag(rest, "--force"),
        source: "cli",
        sessionId: process.env.REX_SESSION?.trim() || undefined,
        blockId: process.env.REX_BLOCK?.trim() || undefined,
        cwd: process.cwd(),
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${res.clip.id} (${res.clip.status}) ${res.audioUrl}`);
      }
      return;
    }

    case "replay": {
      await client.ensureDaemon();
      const clipId = rest[0];
      const res = await client.replay(clipId);
      console.log(res.clip ? `Replaying ${res.clip.id}: ${res.clip.text}` : "No clip available");
      return;
    }

    case "stop": {
      const res = await client.stop();
      console.log(`Stopped (cleared ${res.cleared} queued)`);
      return;
    }

    case "skip": {
      const res = await client.skip();
      console.log(res.skipped ? `Skipped ${res.clipId ?? "current clip"}` : "Nothing playing");
      return;
    }

    case "mute": {
      await client.ensureDaemon();
      await client.mute();
      console.log("Muted");
      return;
    }

    case "unmute": {
      await client.ensureDaemon();
      await client.unmute();
      console.log("Unmuted");
      return;
    }

    case "catchup": {
      await client.ensureDaemon();
      const res = await client.catchup();
      console.log(`Queued ${res.queued} unheard clip(s)`);
      return;
    }

    case "mode": {
      const modeArg = rest[0] as VoiceMode | undefined;
      if (!modeArg || !VALID_MODES.has(modeArg)) {
        console.error("Usage: rex-voice mode <off|on|auto> [--pane <blockId>]");
        process.exitCode = 1;
        return;
      }
      await client.ensureDaemon();
      const paneFlag = getFlagValue(rest, "--pane");
      const pane =
        paneFlag && !paneFlag.startsWith("--")
          ? paneFlag
          : hasFlag(rest, "--pane")
            ? process.env.REX_BLOCK?.trim() || undefined
            : undefined;
      const res = await client.setMode(modeArg, pane);
      console.log(pane ? `Pane ${pane} mode -> ${modeArg}` : `Mode -> ${res.mode}`);
      return;
    }

    case "ls": {
      const limitStr = getFlagValue(rest, "--limit");
      const limit = limitStr && /^\d+$/.test(limitStr) ? Number(limitStr) : 20;
      const status = getFlagValue(rest, "--status") as ClipStatus | undefined;
      const agent = getFlagValue(rest, "--agent");
      const clips = await client.listClips({ limit, status, agent });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(clips, null, 2));
        return;
      }
      if (clips.length === 0) {
        console.log("No clips found.");
        return;
      }
      for (const clip of clips) {
        const preview = clip.text.replace(/\s+/g, " ").slice(0, 72);
        console.log(`${clip.id}  [${clip.status.padEnd(7)}]  ${clip.agent.padEnd(8)}  ${preview}`);
      }
      return;
    }

    case "status": {
      const h = await client.health();
      if (!h) {
        if (hasFlag(rest, "--json")) {
          console.log(JSON.stringify({ ok: false }));
        } else {
          console.log("rex-voice daemon is not running");
        }
        process.exitCode = 1;
        return;
      }
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(h, null, 2));
      } else {
        console.log(
          `rex-voice pid=${h.pid} port=${h.port} mode=${h.mode} muted=${h.muted} ` +
            `queue=${h.queueLength} unheard=${h.unheardCount} ` +
            `rexSpeaker=${h.rexSpeaker.streaming ? "streaming" : "idle"} tts=${h.tts.backend}`,
        );
      }
      return;
    }

    case "ui": {
      await client.ensureDaemon();
      await runVoiceTui(client);
      return;
    }

    case "config": {
      const sub = rest[0] ?? "show";
      const path = defaultConfigPath();
      if (sub === "path") {
        console.log(path);
        return;
      }
      if (sub === "init") {
        const cfg = existsSync(path) ? loadConfig(path) : defaultConfig();
        saveConfig(cfg, path);
        console.log(`Saved config to ${path}`);
        return;
      }
      if (sub === "set-ntfy") {
        const topic = rest[1]?.trim();
        if (!topic || topic.startsWith("--")) {
          console.error("Usage: rex-voice config set-ntfy <topic> [--server <url>] [--token <token>]");
          process.exitCode = 1;
          return;
        }
        const cfg = loadConfig(path);
        cfg.ntfy.enabled = true;
        cfg.ntfy.topic = topic;
        const server = getFlagValue(rest, "--server");
        if (server) cfg.ntfy.serverUrl = server;
        const token = getFlagValue(rest, "--token");
        if (token) cfg.ntfy.token = token;
        saveConfig(cfg, path);
        console.log(`Configured ntfy topic "${topic}" (${cfg.ntfy.serverUrl}) in ${path}`);
        return;
      }
      if (sub === "set-mode") {
        const modeArg = rest[1] as VoiceMode | undefined;
        if (!modeArg || !VALID_MODES.has(modeArg)) {
          console.error("Usage: rex-voice config set-mode <off|on|auto>");
          process.exitCode = 1;
          return;
        }
        const cfg = loadConfig(path);
        cfg.mode = modeArg;
        saveConfig(cfg, path);
        console.log(`Saved default mode "${modeArg}" in ${path}`);
        return;
      }
      if (sub === "set-summarizer") {
        const url = rest[1]?.trim();
        const model = getFlagValue(rest, "--model")?.trim();
        if (!url || url.startsWith("--") || !model) {
          console.error(
            "Usage: rex-voice config set-summarizer <url> --model <model> [--api-key <key>] [--timeout <ms>]",
          );
          process.exitCode = 1;
          return;
        }
        const cfg = loadConfig(path);
        cfg.summarize.url = url;
        cfg.summarize.model = model;
        const apiKey = getFlagValue(rest, "--api-key")?.trim();
        if (apiKey) cfg.summarize.apiKey = apiKey;
        const timeoutStr = getFlagValue(rest, "--timeout")?.trim();
        if (timeoutStr && /^\d+$/.test(timeoutStr)) {
          cfg.summarize.timeoutMs = Number(timeoutStr);
        }
        saveConfig(cfg, path);
        console.log(`Configured HTTP voice summarizer (${model} @ ${url}) in ${path}`);
        return;
      }
      if (sub === "clear-summarizer") {
        const cfg = loadConfig(path);
        delete cfg.summarize.url;
        delete cfg.summarize.model;
        delete cfg.summarize.apiKey;
        delete cfg.summarize.prompt;
        delete cfg.summarize.timeoutMs;
        delete cfg.summarize.command;
        saveConfig(cfg, path);
        console.log(`Cleared voice summarizer config in ${path}`);
        return;
      }
      console.log(JSON.stringify(loadConfig(path), null, 2));
      return;
    }

    case "setup": {
      printSetupGuide();
      return;
    }

    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exitCode = 1;
  }
}

void main(process.argv.slice(2)).catch((err) => {
  if (process.argv[2] === "hook") {
    process.exitCode = 0;
    return;
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
