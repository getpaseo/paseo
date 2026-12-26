import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createOutputMuteCommandHandlers,
  createOutputMuteController,
  createSystemOutputMuteAdapter,
  registerOutputMuteWindow,
  type CommandResult,
  type CommandRunner,
  type OutputMuteAdapter,
  type OutputMuteReadResult,
} from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

class FakeAdapter implements OutputMuteAdapter {
  defaultDeviceId = "sink-a";
  mutedByDevice = new Map<string, boolean>();
  calls: string[] = [];
  setMutedResult = true;
  onReadMuted?: () => Promise<OutputMuteReadResult>;
  onSetMuted?: (deviceId: string, muted: boolean) => Promise<boolean>;

  async readMuted(): Promise<OutputMuteReadResult> {
    this.calls.push(`read:${this.defaultDeviceId}`);
    if (this.onReadMuted) {
      return this.onReadMuted();
    }
    return this.mutedByDevice.get(this.defaultDeviceId)
      ? { status: "muted" }
      : { status: "unmuted", deviceId: this.defaultDeviceId };
  }

  async setMuted(deviceId: string, muted: boolean): Promise<boolean> {
    this.calls.push(`${muted ? "mute" : "unmute"}:${deviceId}`);
    if (this.onSetMuted) {
      return this.onSetMuted(deviceId, muted);
    }
    if (this.setMutedResult) {
      this.mutedByDevice.set(deviceId, muted);
    }
    return this.setMutedResult;
  }
}

class FakeWebContents extends EventEmitter {
  constructor(public readonly id: number) {
    super();
  }
}

function createFakeRunner(respond: (command: string, args: readonly string[]) => CommandResult): {
  calls: Array<{ command: string; args: readonly string[] }>;
  run: CommandRunner;
} {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push({ command, args });
      return respond(command, args);
    },
  };
}

describe("createOutputMuteController", () => {
  it("mutes on first claim and restores the exact device when the claim releases", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(true);

    // Switching default output to already-muted sink-b must still unmute sink-a, never sink-b.
    adapter.defaultDeviceId = "sink-b";
    adapter.mutedByDevice.set("sink-b", true);

    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(false);
    expect(adapter.mutedByDevice.get("sink-b")).toBe(true);
  });

  it("preserves ownership across a failed restore so a later restore retries", async () => {
    const adapter = new FakeAdapter();
    let failNextUnmute = true;
    adapter.onSetMuted = async (deviceId, muted) => {
      if (!muted && failNextUnmute) {
        failNextUnmute = false;
        return false;
      }
      adapter.mutedByDevice.set(deviceId, muted);
      return true;
    };
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(true);

    // Starting and stopping a new dictation keeps ownership of sink-a instead of treating it as user-muted.
    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a", "unmute:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(false);
  });

  it("never unmutes when system output was already muted before dictation", async () => {
    const adapter = new FakeAdapter();
    adapter.mutedByDevice.set("sink-a", true);
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read:sink-a"]);

    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(true);

    // A later dictation after the user unmutes starts clean.
    adapter.mutedByDevice.set("sink-a", false);
    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a", "read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });

  it("treats a device without a mute switch as a graceful no-op", async () => {
    const adapter = new FakeAdapter();
    adapter.onReadMuted = async () => ({ status: "unsupported" });
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read:sink-a"]);
  });

  it("does not restore when setMuted(true) fails", async () => {
    const adapter = new FakeAdapter();
    adapter.setMutedResult = false;
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);
  });

  it("is idempotent for repeated mute, repeated restore, and restore without mute", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.restore(1);
    expect(adapter.calls).toEqual([]);

    await controller.mute(1);
    await controller.mute(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);

    await controller.restore(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });

  it("ref-counts claims across windows and unmutes only after the last window restores", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    // User manually unmutes while window 1 is dictating.
    adapter.mutedByDevice.set("sink-a", false);

    // Window 2 starts dictating: must not re-read or re-mute.
    await controller.mute(2);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);

    // Window 1 finishes: window 2 is still active so no unmute yet.
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);

    // Window 2 finishes: now unmute runs.
    await controller.restore(2);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });

  it("serializes rapid mute-then-restore so audio is never left muted", async () => {
    const readGate = deferred<OutputMuteReadResult>();
    const adapter = new FakeAdapter();
    adapter.onReadMuted = async () => readGate.promise;
    const controller = createOutputMuteController({ adapter });

    const mutePromise = controller.mute(1);
    const restorePromise = controller.restore(1);

    readGate.resolve({ status: "unmuted", deviceId: "sink-a" });
    await Promise.all([mutePromise, restorePromise]);

    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(false);
  });

  it("restoreAll unmutes regardless of remaining window claims", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.mute(2);
    await controller.restoreAll();

    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
    expect(adapter.mutedByDevice.get("sink-a")).toBe(false);

    // Subsequent restore calls are no-ops.
    await controller.restore(1);
    await controller.restore(2);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });

  it("routes mute_output and restore_output commands by senderWebContentsId", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.mute_output(undefined, { senderWebContentsId: 7 });
    await handlers.mute_output(undefined, { senderWebContentsId: undefined });
    await handlers.restore_output(undefined, { senderWebContentsId: undefined });
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);

    await handlers.restore_output(undefined, { senderWebContentsId: 7 });
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });
});

describe("registerOutputMuteWindow", () => {
  it("ignores same-document and subframe navigation and restores on main-frame reload, crash, and destroy", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, controller);

    await controller.mute(42);
    // Same-document hash navigation and subframe navigation must keep the mute claim alive.
    contents.emit("did-start-navigation", {}, "https://app/#hash", true, true);
    contents.emit("did-start-navigation", {}, "https://iframe.example/", false, false);
    await controller.restore(999);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a"]);

    // Main-frame navigation/reload releases the claim.
    contents.emit("did-start-navigation", {}, "https://app/next", false, true);
    await controller.restore(999);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);

    // Renderer crash releases the claim.
    adapter.calls.length = 0;
    await controller.mute(42);
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    await controller.restore(999);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);

    // Destroyed webContents releases the claim.
    const destroyedContents = new FakeWebContents(43);
    registerOutputMuteWindow(destroyedContents, controller);
    adapter.calls.length = 0;
    await controller.mute(43);
    destroyedContents.emit("destroyed");
    await controller.restore(999);
    expect(adapter.calls).toEqual(["read:sink-a", "mute:sink-a", "unmute:sink-a"]);
  });
});

describe("createSystemOutputMuteAdapter", () => {
  it("uses osascript on macOS and treats missing value as unsupported", async () => {
    const fake = createFakeRunner((_cmd, args) => {
      if (args[1]?.includes("output muted of")) {
        return { exitCode: 0, stdout: "false\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "darwin", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unmuted", deviceId: "default" });
    expect(await adapter.setMuted("default", true)).toBe(true);
    expect(await adapter.setMuted("default", false)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "osascript", args: ["-e", "output muted of (get volume settings)"] },
      { command: "osascript", args: ["-e", "set volume output muted true"] },
      { command: "osascript", args: ["-e", "set volume output muted false"] },
    ]);

    const muted = createSystemOutputMuteAdapter({
      platform: "darwin",
      runCommand: createFakeRunner(() => ({ exitCode: 0, stdout: "true\n", stderr: "" })).run,
    });
    expect(await muted.readMuted()).toEqual({ status: "muted" });

    const noSwitch = createSystemOutputMuteAdapter({
      platform: "darwin",
      runCommand: createFakeRunner(() => ({
        exitCode: 0,
        stdout: "missing value\n",
        stderr: "",
      })).run,
    });
    expect(await noSwitch.readMuted()).toEqual({ status: "unsupported" });
  });

  it("pins Linux wpctl mute and restore to the resolved sink ID", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "inspect") {
        return { exitCode: 0, stdout: "id 54, type PipeWire:Interface:Node\n", stderr: "" };
      }
      if (command === "wpctl" && args[0] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.45\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    const read = await adapter.readMuted();
    expect(read).toEqual({ status: "unmuted", deviceId: "54" });
    expect(await adapter.setMuted("54", true)).toBe(true);
    expect(await adapter.setMuted("54", false)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "wpctl", args: ["get-volume", "54"] },
      { command: "wpctl", args: ["set-mute", "54", "1"] },
      { command: "wpctl", args: ["set-mute", "54", "0"] },
    ]);
  });

  it("falls back from wpctl to pactl on Linux and pins the resolved sink name", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl") {
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      }
      if (command === "pactl" && args[0] === "get-default-sink") {
        return { exitCode: 0, stdout: "alsa_output.headphones\n", stderr: "" };
      }
      if (command === "pactl" && args[0] === "get-sink-mute") {
        return { exitCode: 0, stdout: "Mute: no\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({
      status: "unmuted",
      deviceId: "alsa_output.headphones",
    });
    expect(await adapter.setMuted("alsa_output.headphones", true)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "wpctl", args: ["get-volume", "@DEFAULT_AUDIO_SINK@"] },
      { command: "pactl", args: ["get-default-sink"] },
      { command: "pactl", args: ["get-sink-mute", "alsa_output.headphones"] },
      { command: "pactl", args: ["set-sink-mute", "alsa_output.headphones", "1"] },
    ]);
  });

  it("declines Linux writes without a prior successful read selecting a tool", async () => {
    const fake = createFakeRunner(() => ({
      exitCode: -1,
      stdout: "",
      stderr: "",
      notFound: true,
    }));
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.setMuted("54", true)).toBe(false);
    expect(fake.calls).toEqual([]);

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
    fake.calls.length = 0;
    expect(await adapter.setMuted("54", true)).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it("returns unsupported on Windows until native helper lands", async () => {
    const fake = createFakeRunner(() => ({ exitCode: 0, stdout: "false\n", stderr: "" }));
    const adapter = createSystemOutputMuteAdapter({ platform: "win32", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
    expect(await adapter.setMuted("default", true)).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});
