#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { CUE_NAMES, isValidCueName } from "../audio/cues.js";
import { defaultConfig, defaultConfigPath, loadConfig, saveConfig } from "../config.js";
import { VoiceDaemonClient } from "../daemon/client.js";
import { VoiceDaemonEngine } from "../daemon/engine.js";
import { VoiceHttpServer } from "../daemon/server.js";
import { runStopHook, type StopHookKind } from "../hooks/stop-hook.js";
import { VoiceMcpServer } from "../mcp/server.js";
import { ClipStore } from "../store/clip-store.js";
import type {
  ClipStatus,
  CondenseMode,
  SpeakPriority,
  SpeakStyle,
  VoiceMode,
} from "../types.js";
import { createRuntimeAdapters } from "./runtime-adapters.js";
import { runVoiceTui } from "./tui.js";

const VERSION = "0.2.0";
const VALID_MODES = new Set<VoiceMode>(["off", "on", "auto"]);
const VALID_SUBAGENT_MODES = new Set(["suppress", "cue", "speak"]);
const VALID_CONDENSE = new Set<CondenseMode>(["auto", "always", "never"]);
const VALID_STYLES = new Set<SpeakStyle>(["memo", "alert", "brief", "verbatim"]);
const VALID_HOOK_KINDS = new Set<StopHookKind>([
  "agy-stop",
  "claude-stop",
  "codex-stop",
  "pi-stop",
]);

function printHelp(): void {
  console.log(`rex-voice v${VERSION} - local voice output daemon, MCP server, and replayable clip archive

Usage:
  rex-voice say <text...> [--agent <name>] [--voice <name>] [--high|--urgent|--ambient] [--condense <auto|always|never>] [--style <memo|alert|brief|verbatim>] [--cue <name>] [--replace <key>] [--ttl <ms>] [--title <title>] [--no-play] [--force] [--json]
  rex-voice cue <info|success|warn|error|prompt|done> [--force] [--json]
  rex-voice briefing [--agent <name>] [--project <name>] [--limit <n>] [--no-mark-heard] [--voice <name>] [--no-play] [--json]
  rex-voice read <file|-> [--title <title>] [--summary] [--voice <name>] [--no-play] [--force] [--json]
  rex-voice ask <question...> [--choices <a,b,c>] [--timeout <sec>] [--no-wait] [--voice <name>] [--json]
  rex-voice presence [--json]
  rex-voice transcribe <audio-file> [--language <code>] [--prompt <text>] [--json]
  rex-voice replay [clipId]
  rex-voice stop | skip | mute | unmute | catchup
  rex-voice mode <off|on|auto> [--pane [blockId]]
  rex-voice ls [--limit <n>] [--status <status>] [--agent <name>] [--json]
  rex-voice status [--json]
  rex-voice ui
  rex-voice mcp
  rex-voice hook <agy-stop|claude-stop|codex-stop|pi-stop>
  rex-voice daemon <run|start|stop|restart|status>
  rex-voice config [show|path|init|set-ntfy <topic> [--server <url>] [--token <tok>]|set-mode <off|on|auto>|set-subagent <suppress|cue|speak> [--cue <name>]|set-summarizer <url> --model <model> [--api-key <key>] [--timeout <ms>]|clear-summarizer|set-stt <url> [--model <model>] [--api-key <key>] [--language <code>]|clear-stt]
  rex-voice setup
`);
}

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function inferAudioMimeType(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
    case ".mp4":
      return "audio/mp4";
    case ".ogg":
    case ".opus":
      return "audio/ogg";
    case ".webm":
      return "audio/webm";
    case ".flac":
      return "audio/flac";
    case ".wav":
    default:
      return "audio/wav";
  }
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
    stt: adapters.stt,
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
Config file: ${configPath} (${hasConfig ? "exists" : "not created yet; run 'rex-voice config init'"})

1. Antigravity Stop hook (~/.gemini/antigravity/hooks.json):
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

4. Pi extension:
   Copy integrations/pi-extension/rex-voice.ts into ~/.pi/agent/extensions/

5. MCP server registration:
   {
     "command": "${binCmd}",
     "args": ["mcp"]
   }

6. Start daemon and open Voice Inbox TUI:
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
      if (sub === "restart") {
        const ok = await client.restartDaemon();
        if (!ok) {
          console.error("Failed to restart rex-voice daemon");
          process.exitCode = 1;
          return;
        }
        const h = await client.health();
        console.log(
          h
            ? `rex-voice daemon restarted on ${client.baseUrl} (pid ${h.pid}, mode ${h.mode})`
            : `rex-voice daemon restarted on ${client.baseUrl}`,
        );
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
      const valueFlags = new Set([
        "--agent",
        "--voice",
        "--condense",
        "--style",
        "--cue",
        "--replace",
        "--ttl",
        "--title",
      ]);
      const words = positionalArgs(rest, valueFlags);
      const text = words.join(" ").trim();
      if (!text) {
        console.error(
          "Usage: rex-voice say <text...> [--agent <name>] [--voice <name>] [--high|--urgent|--ambient] [--condense <auto|always|never>] [--style <memo|alert|brief|verbatim>] [--cue <name>] [--replace <key>] [--ttl <ms>] [--title <title>] [--no-play] [--force] [--json]",
        );
        process.exitCode = 1;
        return;
      }

      const condenseRaw = getFlagValue(rest, "--condense");
      if (condenseRaw !== undefined && !VALID_CONDENSE.has(condenseRaw as CondenseMode)) {
        console.error("Invalid --condense value (expected auto|always|never)");
        process.exitCode = 1;
        return;
      }

      const styleRaw = getFlagValue(rest, "--style");
      if (styleRaw !== undefined && !VALID_STYLES.has(styleRaw as SpeakStyle)) {
        console.error("Invalid --style value (expected memo|alert|brief|verbatim)");
        process.exitCode = 1;
        return;
      }

      const cueRaw = getFlagValue(rest, "--cue");
      if (cueRaw !== undefined && !isValidCueName(cueRaw)) {
        console.error(`Invalid --cue value (expected ${CUE_NAMES.join("|")})`);
        process.exitCode = 1;
        return;
      }

      const ttlRaw = getFlagValue(rest, "--ttl");
      let ttlMs: number | undefined;
      if (ttlRaw !== undefined) {
        const parsed = Number(ttlRaw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          console.error("Invalid --ttl value (expected positive milliseconds)");
          process.exitCode = 1;
          return;
        }
        ttlMs = Math.floor(parsed);
      }

      const priority: SpeakPriority = hasFlag(rest, "--urgent")
        ? "urgent"
        : hasFlag(rest, "--high")
          ? "high"
          : hasFlag(rest, "--ambient")
            ? "ambient"
            : "normal";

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
        priority,
        condense: condenseRaw as CondenseMode | undefined,
        style: styleRaw as SpeakStyle | undefined,
        cue: cueRaw && isValidCueName(cueRaw) ? cueRaw : undefined,
        replaceKey: getFlagValue(rest, "--replace"),
        ttlMs,
        title: getFlagValue(rest, "--title"),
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

    case "cue": {
      const cueArg = positionalArgs(rest, new Set())[0];
      if (!cueArg || !isValidCueName(cueArg)) {
        console.error(`Usage: rex-voice cue <${CUE_NAMES.join("|")}> [--force] [--json]`);
        process.exitCode = 1;
        return;
      }
      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }
      const res = await client.playCue({
        cue: cueArg,
        blockId: process.env.REX_BLOCK?.trim() || undefined,
        cwd: process.cwd(),
        forcePlay: hasFlag(rest, "--force"),
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          res.played
            ? `cue ${res.cue}: played (${res.sink})`
            : `cue ${res.cue}: skipped (${res.reason ?? "none"})`,
        );
      }
      return;
    }

    case "briefing": {
      const limitStr = getFlagValue(rest, "--limit");
      const limit = limitStr && /^\d+$/.test(limitStr) ? Number(limitStr) : undefined;
      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }
      const res = await client.briefing({
        agent: getFlagValue(rest, "--agent"),
        project: getFlagValue(rest, "--project"),
        limit,
        markHeard: !hasFlag(rest, "--no-mark-heard"),
        voice: getFlagValue(rest, "--voice"),
        autoplay: !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play"),
        forceSpeak: hasFlag(rest, "--force") ? true : undefined,
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.clip) {
        console.log(
          `${res.clip.id} (${res.includedClipIds.length} clip(s), ${res.markedHeard} marked heard) ${res.audioUrl ?? ""}`.trim(),
        );
      } else {
        console.log(`No clips for briefing (${res.reason ?? "empty"})`);
      }
      return;
    }

    case "read": {
      const valueFlags = new Set(["--title", "--voice", "--agent"]);
      const target = positionalArgs(rest, valueFlags)[0];
      if (!target) {
        console.error(
          "Usage: rex-voice read <file|-> [--title <title>] [--summary] [--voice <name>] [--no-play] [--force] [--json]",
        );
        process.exitCode = 1;
        return;
      }

      let text: string | undefined;
      let filePath: string | undefined;
      if (target === "-") {
        text = await readStdinUtf8();
        if (!text.trim()) {
          console.error("No input received on stdin");
          process.exitCode = 1;
          return;
        }
      } else {
        filePath = resolve(target);
        if (!existsSync(filePath)) {
          console.error(`File not found: ${target}`);
          process.exitCode = 1;
          return;
        }
      }

      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }
      const res = await client.read({
        text,
        filePath,
        title: getFlagValue(rest, "--title"),
        mode: hasFlag(rest, "--summary") ? "summary" : "full",
        voice: getFlagValue(rest, "--voice"),
        agent: getFlagValue(rest, "--agent"),
        autoplay: !hasFlag(rest, "--no-autoplay") && !hasFlag(rest, "--no-play"),
        forceSpeak: hasFlag(rest, "--force"),
        sessionId: process.env.REX_SESSION?.trim() || undefined,
        blockId: process.env.REX_BLOCK?.trim() || undefined,
        cwd: process.cwd(),
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${res.clip.id} (${res.chunkCount} chunk(s), ${res.clip.status}) ${res.audioUrl}`);
      }
      return;
    }

    case "ask": {
      const valueFlags = new Set(["--choices", "--timeout", "--voice", "--agent"]);
      const question = positionalArgs(rest, valueFlags).join(" ").trim();
      if (!question) {
        console.error(
          "Usage: rex-voice ask <question...> [--choices <a,b,c>] [--timeout <sec>] [--no-wait] [--voice <name>] [--json]",
        );
        process.exitCode = 1;
        return;
      }

      const choicesRaw = getFlagValue(rest, "--choices");
      const choices = choicesRaw
        ? choicesRaw
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean)
        : undefined;

      const timeoutStr = getFlagValue(rest, "--timeout");
      let timeoutMs: number | undefined;
      if (timeoutStr !== undefined) {
        const seconds = Number(timeoutStr);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          console.error("Invalid --timeout value (expected positive seconds)");
          process.exitCode = 1;
          return;
        }
        timeoutMs = Math.round(seconds * 1000);
      }

      const wait = !hasFlag(rest, "--no-wait");
      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }

      const res = await client.ask({
        question,
        choices: choices && choices.length > 0 ? choices : undefined,
        timeoutMs,
        wait,
        agent: getFlagValue(rest, "--agent") ?? "cli",
        voice: getFlagValue(rest, "--voice"),
        forceSpeak: hasFlag(rest, "--force"),
        sessionId: process.env.REX_SESSION?.trim() || undefined,
        blockId: process.env.REX_BLOCK?.trim() || undefined,
        cwd: process.cwd(),
      });

      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.prompt.status === "answered") {
        console.log(res.prompt.answer ?? "");
      } else if (!wait) {
        console.log(`${res.prompt.id} (${res.prompt.status})`);
      } else {
        console.error(`Prompt ${res.prompt.id} ${res.prompt.status}`);
        process.exitCode = 1;
      }
      return;
    }

    case "presence": {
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
      const p = await client.presence();
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(p, null, 2));
      } else {
        const mic = p.desktopPresence.micInUse ? " mic=in-use" : "";
        console.log(
          `route=${p.activeRoute} mode=${p.mode} muted=${p.muted} ` +
            `rexSpeaker=${p.rexSpeaker.streaming ? "streaming" : "idle"} ` +
            `desktop=${p.desktopPresence.active ? "active" : p.desktopPresence.reason}${mic}`,
        );
      }
      return;
    }

    case "transcribe": {
      const valueFlags = new Set(["--language", "--prompt"]);
      const audioArg = positionalArgs(rest, valueFlags)[0];
      if (!audioArg) {
        console.error(
          "Usage: rex-voice transcribe <audio-file> [--language <code>] [--prompt <text>] [--json]",
        );
        process.exitCode = 1;
        return;
      }
      const resolvedPath = resolve(audioArg);
      if (!existsSync(resolvedPath)) {
        console.error(`Audio file not found: ${audioArg}`);
        process.exitCode = 1;
        return;
      }
      const ok = await client.ensureDaemon();
      if (!ok) {
        console.error("Failed to start rex-voice daemon");
        process.exitCode = 1;
        return;
      }
      const audioBase64 = readFileSync(resolvedPath).toString("base64");
      const res = await client.transcribe(audioBase64, {
        mimeType: inferAudioMimeType(resolvedPath),
        filename: basename(resolvedPath),
        language: getFlagValue(rest, "--language"),
        prompt: getFlagValue(rest, "--prompt"),
      });
      if (hasFlag(rest, "--json")) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.text);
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
      if (sub === "set-subagent") {
        const modeArg = rest[1]?.trim().toLowerCase();
        if (!modeArg || !VALID_SUBAGENT_MODES.has(modeArg)) {
          console.error("Usage: rex-voice config set-subagent <suppress|cue|speak> [--cue <name>]");
          process.exitCode = 1;
          return;
        }
        const cueArg = getFlagValue(rest, "--cue")?.trim().toLowerCase();
        if (cueArg !== undefined && !isValidCueName(cueArg)) {
          console.error(`Invalid cue "${cueArg}". Expected one of: ${CUE_NAMES.join(", ")}`);
          process.exitCode = 1;
          return;
        }
        const cfg = loadConfig(path);
        cfg.audio.subagentMode = modeArg as "suppress" | "cue" | "speak";
        if (cueArg && isValidCueName(cueArg)) {
          cfg.audio.subagentCue = cueArg;
        }
        saveConfig(cfg, path);
        console.log(
          `Saved subagent mode "${cfg.audio.subagentMode}" (cue "${cfg.audio.subagentCue ?? "done"}") in ${path}`,
        );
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
      if (sub === "set-stt") {
        const url = rest[1]?.trim();
        if (!url || url.startsWith("--")) {
          console.error(
            "Usage: rex-voice config set-stt <url> [--model <model>] [--api-key <key>] [--language <code>]",
          );
          process.exitCode = 1;
          return;
        }
        const cfg = loadConfig(path);
        cfg.stt.backend = "http";
        cfg.stt.httpUrl = url;
        const model = getFlagValue(rest, "--model")?.trim();
        if (model) cfg.stt.httpModel = model;
        const apiKey = getFlagValue(rest, "--api-key")?.trim();
        if (apiKey) cfg.stt.httpApiKey = apiKey;
        const language = getFlagValue(rest, "--language")?.trim();
        if (language) cfg.stt.language = language;
        saveConfig(cfg, path);
        console.log(
          `Configured HTTP STT (${cfg.stt.httpModel ?? "whisper-1"} @ ${url}) in ${path}`,
        );
        return;
      }
      if (sub === "clear-stt") {
        const cfg = loadConfig(path);
        cfg.stt.backend = "auto";
        delete cfg.stt.httpUrl;
        delete cfg.stt.httpApiKey;
        delete cfg.stt.httpModel;
        delete cfg.stt.language;
        saveConfig(cfg, path);
        console.log(`Cleared HTTP STT config in ${path}`);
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
