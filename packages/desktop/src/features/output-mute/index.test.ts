import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createSystemOutputMutePlatform,
  resolveWindowsOutputMuteHelperPath,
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

interface WarnEntry {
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

function createWarnRecorder() {
  const warnings: WarnEntry[] = [];
  return {
    warnings,
    warn: (message: string, details?: unknown) => {
      warnings.push({ message, details });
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
  it("mutes on first window claim and runs the bound restore callback on last release", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(true);

    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
    expect(platform.muted).toBe(false);
  });

  it("ref-counts across multiple windows and never re-mutes if the user unmuted manually", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    // User unmutes manually mid-dictation before window 2 starts dictating.
    platform.muted = false;
    await controller.mute(2);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(false);

    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    await controller.restore(2);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("ignores duplicate mute calls, duplicate restore calls, and restore without mute", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.restore(99);
    expect(platform.calls).toEqual([]);

    await controller.mute(1);
    await controller.mute(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    await controller.restore(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("preserves output that was already muted before dictation", async () => {
    const platform = new FakePlatform();
    platform.muted = true;
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(true);
  });

  it("handles unsupported or no-mute-switch devices gracefully", async () => {
    const platform = new FakePlatform();
    platform.shouldMute = false;
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
  });

  it("serializes rapid mute-then-restore in FIFO order", async () => {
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
    const mutePromise = controller.mute(1);
    await muteStarted.promise;

    const restorePromise = controller.restore(1);
    releaseMute.resolve();
    await Promise.all([mutePromise, restorePromise]);

    expect(order).toEqual(["mute:start", "mute:done", "restore"]);
  });

  it("restoreAll clears all active windows and invokes restore once", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.mute(2);
    await controller.restoreAll();
    await controller.restore(1);
    await controller.restore(2);

    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
    expect(platform.muted).toBe(false);
  });

  it("logs thrown restore errors once inside the module and keeps subsequent recordings working", async () => {
    const platform = new FakePlatform();
    const { warnings, warn } = createWarnRecorder();
    platform.restoreThrows = true;
    const controller = createOutputMuteController({ platform, warn });

    await controller.mute(1);
    await expect(controller.restore(1)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("restore");

    platform.restoreThrows = false;
    platform.muted = false;
    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore", "muteIfUnmuted", "restore"]);
    expect(warnings).toHaveLength(1);
  });

  it("logs thrown mute errors once inside the module and keeps subsequent recordings working", async () => {
    const platform = new FakePlatform();
    const { warnings, warn } = createWarnRecorder();
    platform.muteThrows = true;
    const controller = createOutputMuteController({ platform, warn });

    await expect(controller.mute(1)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("mute");

    await controller.restore(1);
    platform.muteThrows = false;
    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "muteIfUnmuted", "restore"]);
    expect(warnings).toHaveLength(1);
  });
});

describe("registerOutputMuteWindow and command handlers", () => {
  it("restores on main-frame navigation, render-process-gone, and destroyed only", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, controller);

    await controller.mute(42);
    contents.emit("did-start-navigation", {}, "https://example.com#hash", true, true);
    contents.emit("did-start-navigation", {}, "https://example.com/iframe", false, false);
    // Flush queue with an unrelated window release; same-document and subframe navigations must be ignored.
    await controller.restore(999);
    expect(platform.muted).toBe(true);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    contents.emit("did-start-navigation", {}, "https://example.com/reload", false, true);
    await controller.mute(42);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore", "muteIfUnmuted"]);

    contents.emit("render-process-gone", {}, { reason: "crashed" });
    await controller.mute(42);
    expect(platform.calls).toEqual([
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
    ]);

    contents.emit("destroyed");
    await controller.mute(7);
    expect(platform.calls).toEqual([
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
      "restore",
      "muteIfUnmuted",
    ]);
  });

  it("keys arg-less mute_output and restore_output commands solely on senderWebContentsId", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.mute_output?.({ windowId: 999 }, undefined);
    expect(platform.calls).toEqual([]);

    await handlers.mute_output?.({ windowId: 999 }, { senderWebContentsId: 10 });
    expect(platform.muted).toBe(true);

    // Ignoring spoofed args means window 999 cannot release window 10's mute claim.
    await handlers.restore_output?.({ windowId: 10 }, { senderWebContentsId: 999 });
    expect(platform.muted).toBe(true);

    await handlers.restore_output?.(undefined, { senderWebContentsId: 10 });
    expect(platform.muted).toBe(false);
  });
});

describe("createSystemOutputMutePlatform", () => {
  it("macOS mutes in a single osascript call and restores default output", async () => {
    const { warnings, warn } = createWarnRecorder();
    const runner = createFakeRunner(() => ({ ok: true, stdout: "muted\n", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn,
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
    expect(warnings).toEqual([]);
  });

  it("macOS returns null without warning when output is already muted", async () => {
    const { warnings, warn } = createWarnRecorder();
    const runner = createFakeRunner(() => ({ ok: true, stdout: "", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: runner.run,
      warn,
    });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(runner.calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("macOS logs non-zero restore failure once through the controller", async () => {
    const { warnings, warn } = createWarnRecorder();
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
      warn,
    });
    const controller = createOutputMuteController({ platform, warn });

    await controller.mute(1);
    await expect(controller.restore(1)).resolves.toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.details)).toContain("audio service unavailable");
  });

  it("Linux wpctl verifies node.name before unmuting the pinned numeric ID", async () => {
    const { warnings, warn } = createWarnRecorder();
    const runner = createLinuxAudioFake({ wpctl: {} });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn,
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
    expect(warnings).toEqual([]);
  });

  it("Linux wpctl skips unmute and warns once when node.name changed (reused PipeWire ID)", async () => {
    const { warnings, warn } = createWarnRecorder();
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
      warn,
    });
    const controller = createOutputMuteController({ platform, warn });

    await controller.mute(1);
    await controller.restore(1);

    expect(formatCalls(runner.calls)).toEqual([
      ["wpctl", "inspect", "@DEFAULT_AUDIO_SINK@"],
      ["wpctl", "get-volume", "47"],
      ["wpctl", "set-mute", "47", "1"],
      ["wpctl", "inspect", "47"],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("identity");
  });

  it("Linux wpctl skips unmute and warns once when re-inspect fails", async () => {
    const { warnings, warn } = createWarnRecorder();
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
      warn,
    });
    const controller = createOutputMuteController({ platform, warn });

    await controller.mute(1);
    await controller.restore(1);

    expect(runner.calls.some((c) => c.args[0] === "set-mute" && c.args[2] === "0")).toBe(false);
    expect(warnings).toHaveLength(1);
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
    const { warnings, warn } = createWarnRecorder();
    const runner = createLinuxAudioFake({
      pactl: {
        defaultSink: "alsa_output.usb-DAC\n",
        sinkMuteOutput: "Other Mute: yes\nMute: no\n",
      },
    });
    const platform = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: runner.run,
      warn,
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
    expect(warnings).toEqual([]);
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

  it("Windows mutes via bundled helper and restores the exact pinned WASAPI endpoint ID", async () => {
    const { warnings, warn } = createWarnRecorder();
    const layout = {
      isPackaged: true,
      resourcesPath: "/app/resources",
      packageRoot: "/repo/packages/desktop",
      arch: "x64",
    };
    const helperPath = resolveWindowsOutputMuteHelperPath(layout);
    const endpointId = "{0.0.0.00000000}.{11111111-2222-3333-4444-555555555555}";
    const runner = createFakeRunner((_command, args) => {
      if (args[0] === "mute") {
        return { ok: true, stdout: `${endpointId}\r\n`, stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({
      platform: "win32",
      layout,
      runCommand: runner.run,
      warn,
    });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    expect(formatCalls(runner.calls)).toEqual([[helperPath, "mute"]]);
    expect(runner.calls[0]?.options.timeoutMs).toBeGreaterThan(0);

    await restore?.();
    expect(formatCalls(runner.calls.slice(1))).toEqual([[helperPath, "unmute", endpointId]]);
    expect(warnings).toEqual([]);
  });

  it("Windows returns null without warning when output is already muted or no audio endpoint exists", async () => {
    const { warnings, warn } = createWarnRecorder();
    const layout = {
      isPackaged: true,
      resourcesPath: "/app/resources",
      packageRoot: "/repo/packages/desktop",
      arch: "x64",
    };
    const helperPath = resolveWindowsOutputMuteHelperPath(layout);
    const runner = createFakeRunner(() => ({ ok: true, stdout: "", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "win32",
      layout,
      runCommand: runner.run,
      warn,
    });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(formatCalls(runner.calls)).toEqual([[helperPath, "mute"]]);
    expect(warnings).toEqual([]);
  });

  it("Windows warns once and never wedges the controller queue when helper binary is missing", async () => {
    const { warnings, warn } = createWarnRecorder();
    const layout = {
      isPackaged: false,
      resourcesPath: "/unused",
      packageRoot: "/repo/packages/desktop",
      arch: "x64",
    };
    const helperPath = resolveWindowsOutputMuteHelperPath(layout);
    const runner = createFakeRunner(() => ({
      ok: false,
      stdout: "",
      stderr: "spawn ENOENT",
      errorCode: "ENOENT",
    }));
    const platform = createSystemOutputMutePlatform({
      platform: "win32",
      layout,
      runCommand: runner.run,
      warn,
    });
    const controller = createOutputMuteController({ platform, warn });

    await controller.mute(1);
    await controller.restore(1);
    await controller.mute(2);
    await controller.restore(2);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("not found");
    expect(formatCalls(runner.calls)).toEqual([
      [helperPath, "mute"],
      [helperPath, "mute"],
    ]);
  });

  it("Windows throws if app layout is omitted so misconfiguration cannot fail silently", () => {
    expect(() =>
      createSystemOutputMutePlatform({
        platform: "win32",
      }),
    ).toThrow(/requires layout on win32/);
  });

  it("Windows logs non-zero mute and restore failures without wedging subsequent recordings", async () => {
    const { warnings, warn } = createWarnRecorder();
    const layout = {
      isPackaged: true,
      resourcesPath: "/app/resources",
      packageRoot: "/repo/packages/desktop",
      arch: "x64",
    };
    const helperPath = resolveWindowsOutputMuteHelperPath(layout);
    const endpointId = "{0.0.0.00000000}.{speakers}";
    let callCount = 0;
    const runner = createFakeRunner((_command, args) => {
      callCount += 1;
      if (callCount === 1) {
        return { ok: false, stdout: "", stderr: "failed to mute default audio output" };
      }
      if (args[0] === "mute") {
        return { ok: true, stdout: `${endpointId}\n`, stderr: "" };
      }
      if (callCount === 3) {
        return { ok: false, stdout: "", stderr: "failed to restore muted audio output" };
      }
      return { ok: true, stdout: "", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({
      platform: "win32",
      layout,
      runCommand: runner.run,
      warn,
    });
    const controller = createOutputMuteController({ platform, warn });

    // Recording 1: mute exits non-zero -> logs warning, returns null, queue stays healthy.
    await controller.mute(1);
    await controller.restore(1);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.details)).toContain("failed to mute");

    // Recording 2: mute succeeds, restore exits non-zero -> logs restore failure once.
    await controller.mute(2);
    await controller.restore(2);
    expect(warnings).toHaveLength(2);
    expect(String(warnings[1]?.details)).toContain("failed to restore");

    // Recording 3: mute and restore both succeed cleanly.
    await controller.mute(3);
    await controller.restore(3);
    expect(warnings).toHaveLength(2);
    expect(formatCalls(runner.calls)).toEqual([
      [helperPath, "mute"],
      [helperPath, "mute"],
      [helperPath, "unmute", endpointId],
      [helperPath, "mute"],
      [helperPath, "unmute", endpointId],
    ]);
  });

  it("resolves Windows helper paths for packaged and local dev layouts", () => {
    expect(
      resolveWindowsOutputMuteHelperPath({
        isPackaged: true,
        resourcesPath: "/app/resources",
        packageRoot: "/repo/packages/desktop",
        arch: "x64",
      }),
    ).toBe(path.join("/app/resources", "bin", "paseo-output-mute.exe"));

    expect(
      resolveWindowsOutputMuteHelperPath({
        isPackaged: false,
        resourcesPath: "/unused",
        packageRoot: "/repo/packages/desktop",
        arch: "arm64",
      }),
    ).toBe(
      path.join(
        "/repo/packages/desktop",
        "native",
        "output-mute",
        "dist",
        "win32-arm64",
        "paseo-output-mute.exe",
      ),
    );
  });

  it.skipIf(process.platform !== "win32")(
    "runs the compiled Windows helper cleanly on win32",
    async (ctx) => {
      const desktopRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "..",
      );
      const layout = {
        isPackaged: false,
        resourcesPath: "",
        packageRoot: desktopRoot,
        arch: process.arch,
      };
      const helperPath = resolveWindowsOutputMuteHelperPath(layout);
      if (!existsSync(helperPath)) {
        if (process.env.CI) {
          throw new Error(`Expected staged Windows helper on CI at ${helperPath}`);
        }
        ctx.skip();
      }

      const { warnings, warn } = createWarnRecorder();
      const platform = createSystemOutputMutePlatform({
        platform: "win32",
        layout,
        warn,
      });
      const restore = await platform.muteIfUnmuted();
      try {
        expect(warnings).toEqual([]);
      } finally {
        await restore?.();
      }
    },
  );

  it("returns null on unsupported platforms without spawning commands", async () => {
    const runner = createFakeRunner(() => ({ ok: true, stdout: "", stderr: "" }));
    const platform = createSystemOutputMutePlatform({
      platform: "freebsd",
      runCommand: runner.run,
    });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(runner.calls).toEqual([]);
  });
});
