import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createSystemOutputMutePlatform,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
} from "./adapters";
import {
  createOutputMuteCommandHandlers,
  createOutputMuteController,
  registerOutputMuteWindow,
  type OutputMutePlatform,
  type OutputMuteRestore,
} from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface LogEntry {
  level: "info" | "warn";
  message: string;
  details: unknown;
}

class FakePlatform implements OutputMutePlatform {
  calls: string[] = [];
  muted = false;
  shouldMute = true;
  muteThrows = false;
  restoreThrows = false;
  onMuteIfUnmuted?: () => Promise<OutputMuteRestore | null>;

  async muteIfUnmuted(): Promise<OutputMuteRestore | null> {
    this.calls.push("muteIfUnmuted");
    if (this.onMuteIfUnmuted) {
      return this.onMuteIfUnmuted();
    }
    if (this.muteThrows) {
      throw new Error("mute failed");
    }
    if (!this.shouldMute || this.muted) {
      return null;
    }
    this.muted = true;
    return async () => {
      this.calls.push("restore");
      if (this.restoreThrows) {
        throw new Error("restore failed");
      }
      this.muted = false;
    };
  }
}

class FakeWebContents extends EventEmitter {
  constructor(public readonly id: number) {
    super();
  }
}

function createFakeRunner(
  respond: (command: string, args: readonly string[], options: CommandOptions) => CommandResult,
): {
  calls: Array<{ command: string; args: readonly string[]; options: CommandOptions }>;
  run: CommandRunner;
} {
  const calls: Array<{ command: string; args: readonly string[]; options: CommandOptions }> = [];
  return {
    calls,
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return respond(command, args, options);
    },
  };
}

function createLogRecorder() {
  const entries: LogEntry[] = [];
  return {
    entries,
    warnings: () => entries.filter((entry) => entry.level === "warn"),
    infos: () => entries.filter((entry) => entry.level === "info"),
    info: (message: string, details?: unknown) => {
      entries.push({ level: "info", message, details });
    },
    warn: (message: string, details?: unknown) => {
      entries.push({ level: "warn", message, details });
    },
  };
}

function formatCalls(
  calls: ReadonlyArray<{ command: string; args: readonly string[] }>,
): string[][] {
  return calls.map((call) => [call.command].concat(call.args));
}

const WPCTL_SPEAKERS_INSPECT = [
  "id 47, type PipeWire:Interface:Node",
  '    node.name = "alsa_output.pci-0000_00_1f.3.analog-stereo"',
].join("\n");

const WPCTL_HEADSET_INSPECT = [
  "id 47, type PipeWire:Interface:Node",
  '    node.name = "bluez_output.AA_BB_CC_DD_EE_FF.1"',
].join("\n");

interface LinuxAudioState {
  wpctl?: {
    inspectOutputs?: CommandResult[];
    volumeOutput?: string;
    setMuteResult?: CommandResult;
  };
  pactl?: {
    defaultSink: string;
    sinkMuteOutput: string;
    setSinkMuteResult?: CommandResult;
  };
}

function createLinuxAudioFake(state: LinuxAudioState) {
  let inspectIndex = 0;
  return createFakeRunner((command, args) => {
    if (command === "wpctl") {
      if (!state.wpctl) {
        return { ok: false, stdout: "", stderr: "not found" };
      }
      if (args[0] === "inspect") {
        const outputs = state.wpctl.inspectOutputs ?? [
          { ok: true, stdout: WPCTL_SPEAKERS_INSPECT, stderr: "" },
        ];
        const result = outputs[Math.min(inspectIndex, outputs.length - 1)]!;
        inspectIndex += 1;
        return result;
      }
      if (args[0] === "get-volume") {
        return { ok: true, stdout: state.wpctl.volumeOutput ?? "Volume: 0.45\n", stderr: "" };
      }
      if (args[0] === "set-mute") {
        return state.wpctl.setMuteResult ?? { ok: true, stdout: "", stderr: "" };
      }
    }
    if (command === "pactl" && state.pactl) {
      if (args[0] === "get-default-sink") {
        return { ok: true, stdout: state.pactl.defaultSink, stderr: "" };
      }
      if (args[0] === "get-sink-mute") {
        return { ok: true, stdout: state.pactl.sinkMuteOutput, stderr: "" };
      }
      if (args[0] === "set-sink-mute") {
        return state.pactl.setSinkMuteResult ?? { ok: true, stdout: "", stderr: "" };
      }
    }
    throw new Error(`Unexpected OS command: ${command} ${args.join(" ")}`);
  });
}

describe("createOutputMuteController", () => {
  it("mutes on first window desire, restores on last clear, and logs structured transitions", async () => {
    const platform = new FakePlatform();
    const logs = createLogRecorder();
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(true);

    await controller.setWindowDesired(1, false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
    expect(platform.muted).toBe(false);

    expect(logs.warnings()).toEqual([]);
    expect(logs.infos()).toEqual([
      {
        level: "info",
        message: "[output-mute] transition",
        details: { desiredMuted: true, action: "mute", outcome: "muted", windows: 1 },
      },
      {
        level: "info",
        message: "[output-mute] transition",
        details: { desiredMuted: false, action: "restore", outcome: "restored", windows: 0 },
      },
    ]);
  });

  it("coalesces rapid start->stop in the same turn into zero OS calls", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    const p1 = controller.setWindowDesired(1, true);
    const p2 = controller.setWindowDesired(1, false);
    await Promise.all([p1, p2]);

    expect(platform.calls).toEqual([]);
    expect(platform.muted).toBe(false);
  });

  it("tracks multi-window desired state idempotently and never re-mutes after manual unmute", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.setWindowDesired(99, false);
    expect(platform.calls).toEqual([]);

    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, true);
    // User unmutes manually mid-dictation before window 2 starts dictating.
    platform.muted = false;
    await controller.setWindowDesired(2, true);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(false);

    await controller.setWindowDesired(1, false);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    await controller.setWindowDesired(2, false);
    await controller.setWindowDesired(2, false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("preserves output that was already muted before dictation", async () => {
    const platform = new FakePlatform();
    platform.muted = true;
    const logs = createLogRecorder();
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, false);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(true);
    expect(logs.infos().map((entry) => entry.details)).toEqual([
      { desiredMuted: true, action: "mute", outcome: "noop", windows: 1 },
      { desiredMuted: false, action: "restore", outcome: "noop", windows: 0 },
    ]);
  });

  it("handles unsupported or no-mute-switch devices gracefully", async () => {
    const platform = new FakePlatform();
    platform.shouldMute = false;
    const controller = createOutputMuteController({ platform });

    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, false);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
  });

  it("converges immediately to restore when cleared while mute is in flight", async () => {
    const muteStarted = deferred<void>();
    const releaseMute = deferred<void>();
    const order: string[] = [];
    const platform = new FakePlatform();
    platform.onMuteIfUnmuted = async () => {
      order.push("mute:start");
      muteStarted.resolve();
      await releaseMute.promise;
      order.push("mute:done");
      return async () => {
        order.push("restore");
      };
    };

    const controller = createOutputMuteController({ platform });
    const mutePromise = controller.setWindowDesired(1, true);
    await muteStarted.promise;

    const restorePromise = controller.setWindowDesired(1, false);
    releaseMute.resolve();
    await Promise.all([mutePromise, restorePromise]);

    expect(order).toEqual(["mute:start", "mute:done", "restore"]);
  });

  it("restoreAll clears all active windows and awaits settlement even when mute is in flight", async () => {
    const muteStarted = deferred<void>();
    const releaseMute = deferred<void>();
    const order: string[] = [];
    const platform = new FakePlatform();
    platform.onMuteIfUnmuted = async () => {
      order.push("mute:start");
      muteStarted.resolve();
      await releaseMute.promise;
      order.push("mute:done");
      return async () => {
        order.push("restore");
      };
    };

    const controller = createOutputMuteController({ platform });
    const mute1 = controller.setWindowDesired(1, true);
    await muteStarted.promise;
    const mute2 = controller.setWindowDesired(2, true);

    const restoreAllPromise = controller.restoreAll();
    releaseMute.resolve();
    await Promise.all([mute1, mute2, restoreAllPromise]);

    expect(order).toEqual(["mute:start", "mute:done", "restore"]);

    // Subsequent clears after restoreAll are no-ops.
    await controller.setWindowDesired(1, false);
    await controller.setWindowDesired(2, false);
    expect(order).toEqual(["mute:start", "mute:done", "restore"]);
  });

  it("does not strand a ghost window blocking other windows when mute fails", async () => {
    const platform = new FakePlatform();
    const logs = createLogRecorder();
    platform.muteThrows = true;
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    // Window 1 fails to mute and never sends false.
    await expect(controller.setWindowDesired(1, true)).resolves.toBeUndefined();
    expect(logs.warnings()).toHaveLength(1);

    // Window 2 must still be able to mute without waiting for window 1 to clear.
    platform.muteThrows = false;
    await controller.setWindowDesired(2, true);
    expect(platform.muted).toBe(true);
    expect(platform.calls).toEqual(["muteIfUnmuted", "muteIfUnmuted"]);

    // A late clear from window 1 must not unmute window 2.
    await controller.setWindowDesired(1, false);
    expect(platform.muted).toBe(true);

    await controller.setWindowDesired(2, false);
    expect(platform.muted).toBe(false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "muteIfUnmuted", "restore"]);
  });

  it("logs thrown restore errors once inside the module and keeps subsequent recordings working", async () => {
    const platform = new FakePlatform();
    const logs = createLogRecorder();
    platform.restoreThrows = true;
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    await expect(controller.setWindowDesired(1, false)).resolves.toBeUndefined();
    expect(logs.warnings()).toHaveLength(1);
    expect(logs.warnings()[0]?.message).toContain("[output-mute]");

    platform.restoreThrows = false;
    platform.muted = false;
    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore", "muteIfUnmuted", "restore"]);
    expect(logs.warnings()).toHaveLength(1);
  });
});

describe("registerOutputMuteWindow and command handlers", () => {
  it("clears window desire on main-frame navigation, render-process-gone, and destroyed only", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, controller);

    await controller.setWindowDesired(42, true);
    contents.emit("did-start-navigation", {}, "https://example.com#hash", true, true);
    contents.emit("did-start-navigation", {}, "https://example.com/iframe", false, false);
    await controller.setWindowDesired(999, false);
    expect(platform.muted).toBe(true);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    contents.emit("did-start-navigation", {}, "https://example.com/reload", false, true);
    await controller.setWindowDesired(999, false);
    expect(platform.muted).toBe(false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);

    await controller.setWindowDesired(42, true);
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    await controller.setWindowDesired(999, false);
    expect(platform.muted).toBe(false);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore", "muteIfUnmuted", "restore"]);

    await controller.setWindowDesired(42, true);
    contents.emit("destroyed");
    await controller.setWindowDesired(999, false);
    expect(platform.muted).toBe(false);
    expect(platform.calls).toEqual([
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
      "restore",
    ]);
  });

  it("authenticates set_output_mute_desired solely via senderWebContentsId and validates muted", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.set_output_mute_desired?.({ muted: true, windowId: 999 }, undefined);
    await handlers.set_output_mute_desired?.({ muted: "yes" }, { senderWebContentsId: 10 });
    expect(platform.calls).toEqual([]);

    await handlers.set_output_mute_desired?.(
      { muted: true, windowId: 999 },
      { senderWebContentsId: 10 },
    );
    expect(platform.muted).toBe(true);

    // Spoofed windowId cannot clear another window's desired mute.
    await handlers.set_output_mute_desired?.(
      { muted: false, windowId: 10 },
      { senderWebContentsId: 999 },
    );
    expect(platform.muted).toBe(true);

    await handlers.set_output_mute_desired?.({ muted: false }, { senderWebContentsId: 10 });
    expect(platform.muted).toBe(false);
  });
});

describe("createSystemOutputMutePlatform", () => {
  it("macOS mutes in a single osascript call and restores default output", async () => {
    const logs = createLogRecorder();
    const runner = createFakeRunner(() => ({ ok: true, stdout: "muted\n", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn: logs.warn,
    });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe("osascript");
    expect(runner.calls[0]?.args).toEqual([
      "-e",
      "if output muted of (get volume settings) is false then",
      "-e",
      "set volume output muted true",
      "-e",
      'return "muted"',
      "-e",
      "end if",
    ]);
    expect(runner.calls[0]?.options.env.LC_ALL).toBe("C");
    expect(runner.calls[0]?.options.timeoutMs).toBeGreaterThan(0);

    await restore?.();
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]?.command).toBe("osascript");
    expect(runner.calls[1]?.args).toEqual(["-e", "set volume output muted false"]);
    expect(logs.warnings()).toEqual([]);
  });

  it("macOS returns null without warning when output is already muted", async () => {
    const logs = createLogRecorder();
    const runner = createFakeRunner(() => ({ ok: true, stdout: "", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn: logs.warn,
    });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(runner.calls).toHaveLength(1);
    expect(logs.warnings()).toEqual([]);
  });

  it("macOS surfaces non-zero mute failure so the controller evicts the failed window", async () => {
    const logs = createLogRecorder();
    let callCount = 0;
    const runner = createFakeRunner(() => {
      callCount += 1;
      if (callCount === 1) {
        return { ok: false, stdout: "", stderr: "osascript timed out" };
      }
      return { ok: true, stdout: "muted\n", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn: logs.warn,
    });
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    expect(logs.warnings()).toHaveLength(1);

    // Window 2 can mute cleanly without window 1 ever releasing.
    await controller.setWindowDesired(2, true);
    expect(runner.calls).toHaveLength(2);
    await controller.setWindowDesired(2, false);
    expect(runner.calls).toHaveLength(3);
  });

  it("macOS logs non-zero restore failure once through the controller", async () => {
    const logs = createLogRecorder();
    let callCount = 0;
    const runner = createFakeRunner(() => {
      callCount += 1;
      if (callCount === 1) {
        return { ok: true, stdout: "muted\n", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "audio service unavailable" };
    });
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn: logs.warn,
    });
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    await expect(controller.setWindowDesired(1, false)).resolves.toBeUndefined();
    expect(logs.warnings()).toHaveLength(1);
    expect(String((logs.warnings()[0]?.details as { error?: unknown })?.error)).toContain(
      "audio service unavailable",
    );
  });

  it("Linux wpctl verifies node.name before unmuting the pinned numeric ID", async () => {
    const logs = createLogRecorder();
    const runner = createLinuxAudioFake({ wpctl: {} });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn: logs.warn,
    });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    expect(formatCalls(runner.calls)).toEqual([
      ["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"],
      ["wpctl", "get-volume", "47"],
      ["wpctl", "set-mute", "47", "1"],
    ]);

    await restore?.();
    expect(formatCalls(runner.calls.slice(3))).toEqual([
      ["wpctl", "inspect", "47"],
      ["wpctl", "set-mute", "47", "0"],
    ]);
    expect(logs.warnings()).toEqual([]);
  });

  it("Linux wpctl skips unmute and warns once when node.name changed (reused PipeWire ID)", async () => {
    const logs = createLogRecorder();
    const runner = createLinuxAudioFake({
      wpctl: {
        inspectOutputs: [
          { ok: true, stdout: WPCTL_SPEAKERS_INSPECT, stderr: "" },
          { ok: true, stdout: WPCTL_HEADSET_INSPECT, stderr: "" },
        ],
      },
    });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn: logs.warn,
    });
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, false);

    expect(formatCalls(runner.calls)).toEqual([
      ["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"],
      ["wpctl", "get-volume", "47"],
      ["wpctl", "set-mute", "47", "1"],
      ["wpctl", "inspect", "47"],
    ]);
    expect(logs.warnings()).toHaveLength(1);
    expect(logs.warnings()[0]?.message).toContain("identity");
  });

  it("Linux wpctl skips unmute and warns once when re-inspect fails", async () => {
    const logs = createLogRecorder();
    const runner = createLinuxAudioFake({
      wpctl: {
        inspectOutputs: [
          { ok: true, stdout: WPCTL_SPEAKERS_INSPECT, stderr: "" },
          { ok: false, stdout: "", stderr: "Object 47 not found" },
        ],
      },
    });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn: logs.warn,
    });
    const controller = createOutputMuteController({
      platform,
      info: logs.info,
      warn: logs.warn,
    });

    await controller.setWindowDesired(1, true);
    await controller.setWindowDesired(1, false);

    expect(runner.calls.some((c) => c.args[0] === "set-mute" && c.args[2] === "0")).toBe(false);
    expect(logs.warnings()).toHaveLength(1);
  });

  it("Linux wpctl preserves an already-muted sink", async () => {
    const runner = createLinuxAudioFake({
      wpctl: {
        inspectOutputs: [
          {
            ok: true,
            stdout: 'id 47, type PipeWire:Interface:Node\n  * node.name = "sink.default"\n',
            stderr: "",
          },
        ],
        volumeOutput: "Volume: 0.45 [MUTED]\n",
      },
    });
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: runner.run });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(formatCalls(runner.calls)).toEqual([
      ["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"],
      ["wpctl", "get-volume", "47"],
    ]);
  });

  it("Linux falls back to pactl with LC_ALL=C, anchored Mute parsing, and pinned sink name", async () => {
    const logs = createLogRecorder();
    const runner = createLinuxAudioFake({
      pactl: {
        defaultSink: "alsa_output.usb-DAC\n",
        sinkMuteOutput: "Other Mute: yes\nMute: no\n",
      },
    });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn: logs.warn,
    });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    for (const call of runner.calls) {
      expect(call.options.env.LC_ALL).toBe("C");
      expect(call.options.timeoutMs).toBeGreaterThan(0);
    }

    await restore?.();
    expect(formatCalls(runner.calls.filter((c) => c.command === "pactl"))).toEqual([
      ["pactl", "get-default-sink"],
      ["pactl", "get-sink-mute", "alsa_output.usb-DAC"],
      ["pactl", "set-sink-mute", "alsa_output.usb-DAC", "1"],
      ["pactl", "set-sink-mute", "alsa_output.usb-DAC", "0"],
    ]);
    expect(logs.warnings()).toEqual([]);
  });

  it("Linux pactl rejects non-anchored Mute substrings", async () => {
    const runner = createLinuxAudioFake({
      pactl: {
        defaultSink: "alsa_output.usb-DAC\n",
        sinkMuteOutput: "Other Mute: no\n",
      },
    });
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: runner.run });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(runner.calls.some((c) => c.args[0] === "set-sink-mute")).toBe(false);
  });

  it("Linux pactl discovery and get-sink-mute failures evict window 1 so window 2 can mute once the sink recovers", async () => {
    for (const failureStep of ["get-default-sink", "get-sink-mute"] as const) {
      const logs = createLogRecorder();
      let recovered = false;
      const runner = createFakeRunner((command, args) => {
        if (command === "wpctl") {
          return { ok: false, stdout: "", stderr: "not found" };
        }
        if (command === "pactl") {
          if (args[0] === "get-default-sink") {
            return failureStep === "get-default-sink" && !recovered
              ? { ok: false, stdout: "", stderr: "Connection failure: Connection refused" }
              : { ok: true, stdout: "bluez_output.headset\n", stderr: "" };
          }
          if (args[0] === "get-sink-mute") {
            return failureStep === "get-sink-mute" && !recovered
              ? { ok: false, stdout: "", stderr: "Failure: No such entity" }
              : { ok: true, stdout: "Mute: no\n", stderr: "" };
          }
          if (args[0] === "set-sink-mute") {
            return { ok: true, stdout: "", stderr: "" };
          }
        }
        throw new Error(`Unexpected OS command: ${command} ${args.join(" ")}`);
      });
      const platform = createSystemOutputMutePlatform({
        platform: "linux",
        runCommand: runner.run,
        warn: logs.warn,
      });
      const controller = createOutputMuteController({
        platform,
        info: logs.info,
        warn: logs.warn,
      });

      // Window 1 fails during sink lookup/discovery and never sends false.
      await controller.setWindowDesired(1, true);
      expect(logs.warnings()).toHaveLength(1);

      // Once the audio service recovers, window 2 must still be able to mute and restore.
      recovered = true;
      await controller.setWindowDesired(2, true);
      expect(
        formatCalls(
          runner.calls.filter((c) => c.command === "pactl" && c.args[0] === "set-sink-mute"),
        ),
      ).toEqual([["pactl", "set-sink-mute", "bluez_output.headset", "1"]]);

      await controller.setWindowDesired(2, false);
      expect(
        formatCalls(
          runner.calls.filter((c) => c.command === "pactl" && c.args[0] === "set-sink-mute"),
        ),
      ).toEqual([
        ["pactl", "set-sink-mute", "bluez_output.headset", "1"],
        ["pactl", "set-sink-mute", "bluez_output.headset", "0"],
      ]);
    }
  });

  it("Linux falls back to pactl when wpctl inspect omits node.name", async () => {
    const runner = createLinuxAudioFake({
      wpctl: {
        inspectOutputs: [{ ok: true, stdout: "id 47, type PipeWire:Interface:Node\n", stderr: "" }],
      },
      pactl: {
        defaultSink: "alsa_output.usb-DAC\n",
        sinkMuteOutput: "Mute: no\n",
      },
    });
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: runner.run });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    await restore?.();
    expect(runner.calls.filter((c) => c.command === "pactl").map((c) => c.args[0])).toEqual([
      "get-default-sink",
      "get-sink-mute",
      "set-sink-mute",
      "set-sink-mute",
    ]);
  });

  it("returns null on unsupported platforms without spawning commands", async () => {
    const runner = createFakeRunner(() => ({ ok: true, stdout: "", stderr: "" }));
    const platform = createSystemOutputMutePlatform({ platform: "win32", runCommand: runner.run });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(runner.calls).toEqual([]);
  });
});
