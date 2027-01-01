import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DesktopPresenceProbe,
  evaluateDesktopPresence,
  parseConsoleUsersPresence,
  parseHidIdleSeconds,
  parseNativePresenceJson,
} from "./presence.js";

describe("DesktopPresenceProbe", () => {
  it("parses unlocked active console session and HID idle time", () => {
    const consoleOut = `
      "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes,"kCGSSessionUserNameKey"="alice"})
    `;
    const parsed = parseConsoleUsersPresence(consoleOut);
    assert.deepEqual(parsed, { recognized: true, screenLocked: false, onConsole: true });

    const hidOut = `
      |   "HIDIdleTime" = 14408711791
    `;
    assert.equal(parseHidIdleSeconds(hidOut), 14);
  });

  it("evaluates clamshell, external display sleep, and active external monitor states", () => {
    // Clamshell MacBook with awake external monitor -> active
    const clamshellDesk = evaluateDesktopPresence(
      {
        screenLocked: false,
        onConsole: true,
        lidClosed: true,
        onlineDisplays: 1,
        externalDisplays: 1,
        anyDisplayAwake: true,
        idleSeconds: 10,
      },
      300,
    );
    assert.equal(clamshellDesk.active, true);
    assert.equal(clamshellDesk.reason, "active");

    // External monitor turned off -> display asleep -> away immediately
    const screenOff = evaluateDesktopPresence(
      {
        screenLocked: false,
        onConsole: true,
        lidClosed: true,
        onlineDisplays: 0,
        externalDisplays: 0,
        anyDisplayAwake: false,
        idleSeconds: 3,
      },
      300,
    );
    assert.equal(screenOff.active, false);
    assert.equal(screenOff.reason, "display-asleep");

    // Lid closed with 0 external monitors (even before displaysleepnow fires) -> away immediately
    const lidShut = evaluateDesktopPresence(
      {
        screenLocked: false,
        onConsole: true,
        lidClosed: true,
        onlineDisplays: 1,
        externalDisplays: 0,
        anyDisplayAwake: true,
        idleSeconds: 1,
      },
      300,
    );
    assert.equal(lidShut.active, false);
    assert.equal(lidShut.reason, "lid-closed");

    // Parses native --presence JSON
    const native = parseNativePresenceJson(
      JSON.stringify({
        screenLocked: false,
        onConsole: true,
        lidClosed: true,
        onlineDisplays: 1,
        externalDisplays: 1,
        anyDisplayAwake: true,
        idleSeconds: 22,
      }),
    );
    assert.deepEqual(native, {
      screenLocked: false,
      onConsole: true,
      lidClosed: true,
      onlineDisplays: 1,
      externalDisplays: 1,
      anyDisplayAwake: true,
      idleSeconds: 22,
    });
  });

  it("detects locked screen, off-console, and idle thresholds", async () => {
    let rootOut = `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSessionLoginDoneKey"=Yes})`;
    let hidOut = `"HIDIdleTime" = 12000000000`; // 12s

    const probe = new DesktopPresenceProbe({
      platform: "darwin",
      idleThresholdSec: 300,
      cacheTtlMs: 0,
      runner: async (_file, args) => {
        if (args.includes("Root")) return { stdout: rootOut, stderr: "" };
        return { stdout: hidOut, stderr: "" };
      },
    });

    const active = await probe.getStatus();
    assert.equal(active.available, true);
    assert.equal(active.active, true);
    assert.equal(active.reason, "active");
    assert.equal(active.idleSeconds, 12);

    // Idle past threshold
    hidOut = `"HIDIdleTime" = 420000000000`; // 420s
    const idle = await probe.getStatus();
    assert.equal(idle.active, false);
    assert.equal(idle.reason, "idle");

    // Screen locked overrides low idle
    hidOut = `"HIDIdleTime" = 1000000000`;
    rootOut = `"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=Yes,"kCGSessionLoginDoneKey"=Yes})`;
    const locked = await probe.getStatus();
    assert.equal(locked.active, false);
    assert.equal(locked.screenLocked, true);
    assert.equal(locked.reason, "screen-locked");

    // Non-darwin returns unsupported
    const linuxProbe = new DesktopPresenceProbe({ platform: "linux" });
    const unsupported = await linuxProbe.getStatus();
    assert.equal(unsupported.available, false);
    assert.equal(unsupported.active, false);
    assert.equal(unsupported.reason, "unsupported");
  });

  it("suppresses presence when micInUse is true unless suppressDuringMicUse is false", async () => {
    const baseSignals = {
      screenLocked: false,
      onConsole: true,
      lidClosed: false,
      onlineDisplays: 1,
      externalDisplays: 0,
      anyDisplayAwake: true,
      idleSeconds: 5,
      micInUse: true,
    };

    // Suppressed by default (both no-options and numeric idleThresholdSec overload)
    const suppressedDefault = evaluateDesktopPresence(baseSignals);
    assert.equal(suppressedDefault.active, false);
    assert.equal(suppressedDefault.reason, "mic-in-use");
    assert.equal(suppressedDefault.micInUse, true);

    const suppressedNumeric = evaluateDesktopPresence(baseSignals, 300);
    assert.equal(suppressedNumeric.active, false);
    assert.equal(suppressedNumeric.reason, "mic-in-use");

    // Allowed when suppressDuringMicUse is explicitly false
    const allowed = evaluateDesktopPresence(baseSignals, {
      idleThresholdSec: 300,
      suppressDuringMicUse: false,
    });
    assert.equal(allowed.active, true);
    assert.equal(allowed.reason, "active");
    assert.equal(allowed.micInUse, true);

    // Higher-priority away signals (screen-locked, lid-closed) still take precedence over mic-in-use
    const lockedWithMic = evaluateDesktopPresence({ ...baseSignals, screenLocked: true });
    assert.equal(lockedWithMic.reason, "screen-locked");

    const lidClosedWithMic = evaluateDesktopPresence({ ...baseSignals, lidClosed: true });
    assert.equal(lidClosedWithMic.reason, "lid-closed");

    // mic-in-use takes precedence over idle
    const idleWithMic = evaluateDesktopPresence({ ...baseSignals, idleSeconds: 600 }, 300);
    assert.equal(idleWithMic.reason, "mic-in-use");

    // parseNativePresenceJson parses micInUse boolean
    const parsedNative = parseNativePresenceJson(
      JSON.stringify({
        screenLocked: false,
        onConsole: true,
        lidClosed: false,
        onlineDisplays: 1,
        externalDisplays: 0,
        anyDisplayAwake: true,
        idleSeconds: 4,
        micInUse: true,
      }),
    );
    assert.equal(parsedNative?.micInUse, true);

    const parsedFalse = parseNativePresenceJson(
      JSON.stringify({
        screenLocked: false,
        onConsole: true,
        micInUse: false,
      }),
    );
    assert.equal(parsedFalse?.micInUse, false);

    // DesktopPresenceProbe respects suppressDuringMicUse via options, override, and setter
    const probe = new DesktopPresenceProbe({
      platform: "darwin",
      nativePlayerBin: "/fake/rex-voice-play",
      cacheTtlMs: 60_000,
      runner: async () => ({
        stdout: JSON.stringify(baseSignals),
        stderr: "",
      }),
    });

    const viaDefault = await probe.getStatus();
    assert.equal(viaDefault.active, false);
    assert.equal(viaDefault.reason, "mic-in-use");
    assert.equal(viaDefault.micInUse, true);

    const viaOverride = await probe.getStatus({ suppressDuringMicUse: false });
    assert.equal(viaOverride.active, true);
    assert.equal(viaOverride.reason, "active");

    // Default cache should remain intact (not polluted by override)
    const viaDefaultAgain = await probe.getStatus();
    assert.equal(viaDefaultAgain.active, false);
    assert.equal(viaDefaultAgain.reason, "mic-in-use");

    // Setter clears cache and updates default behavior
    probe.setSuppressDuringMicUse(false);
    const afterSetter = await probe.getStatus();
    assert.equal(afterSetter.active, true);
    assert.equal(afterSetter.reason, "active");
  });
});
