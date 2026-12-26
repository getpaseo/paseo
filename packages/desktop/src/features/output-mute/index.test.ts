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
  type OutputMuteBackend,
  type OutputMuteController,
  type OutputMuteReadResult,
  type OutputMuteTarget,
} from "./index";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function targetId(target: OutputMuteTarget): string {
  return `${target.backend}:${target.deviceId}`;
}

class FakeAdapter implements OutputMuteAdapter {
  defaultTarget: OutputMuteTarget = { backend: "wpctl", deviceId: "sink-a" };
  mutedByTarget = new Map<string, boolean>();
  calls: string[] = [];
  setMutedResult = true;
  onReadMuted?: () => Promise<OutputMuteReadResult>;
  onSetMuted?: (target: OutputMuteTarget, muted: boolean) => Promise<boolean>;

  async readMuted(): Promise<OutputMuteReadResult> {
    this.calls.push(`read:${targetId(this.defaultTarget)}`);
    if (this.onReadMuted) {
      return this.onReadMuted();
    }
    return this.mutedByTarget.get(targetId(this.defaultTarget))
      ? { status: "muted" }
      : { status: "unmuted", target: this.defaultTarget };
  }

  async setMuted(target: OutputMuteTarget, muted: boolean): Promise<boolean> {
    this.calls.push(`${muted ? "mute" : "unmute"}:${targetId(target)}`);
    if (this.onSetMuted) {
      return this.onSetMuted(target, muted);
    }
    if (this.setMutedResult) {
      this.mutedByTarget.set(targetId(target), muted);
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
  it("mutes on first claim and restores the exact target when the claim releases", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(true);

    // Switching default output to already-muted sink-b must still unmute sink-a, never sink-b.
    adapter.defaultTarget = { backend: "wpctl", deviceId: "sink-b" };
    adapter.mutedByTarget.set("wpctl:sink-b", true);

    await controller.restore(1);
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(false);
    expect(adapter.mutedByTarget.get("wpctl:sink-b")).toBe(true);
  });

  it("keeps muting new default outputs even when restoring a disconnected sink previously failed", async () => {
    const adapter = new FakeAdapter();
    let failSinkAUnmute = true;
    adapter.onSetMuted = async (target, muted) => {
      if (!muted && target.deviceId === "sink-a" && failSinkAUnmute) {
        return false;
      }
      adapter.mutedByTarget.set(targetId(target), muted);
      return true;
    };
    const controller = createOutputMuteController({ adapter });

    // Mute headphones A, unplug/fail unmute on release.
    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(true);

    // Switch default output to speakers B and start a new recording:
    // retries A, still reads and mutes B.
    adapter.defaultTarget = { backend: "wpctl", deviceId: "sink-b" };
    await controller.mute(1);
    expect(adapter.mutedByTarget.get("wpctl:sink-b")).toBe(true);

    // Headphones A come back before release: both A and B get unmuted cleanly.
    failSinkAUnmute = false;
    await controller.restore(1);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(false);
    expect(adapter.mutedByTarget.get("wpctl:sink-b")).toBe(false);
  });

  it("preserves backend identity when a pending restore retries after another backend read", async () => {
    const adapter = new FakeAdapter();
    let failFirstWpctlUnmute = true;
    adapter.onSetMuted = async (target, muted) => {
      if (!muted && target.backend === "wpctl" && failFirstWpctlUnmute) {
        failFirstWpctlUnmute = false;
        return false;
      }
      adapter.mutedByTarget.set(targetId(target), muted);
      return true;
    };
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    // Next recording switches to pactl backend.
    adapter.defaultTarget = { backend: "pactl", deviceId: "alsa_output.speakers" };
    await controller.mute(1);
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
      "read:pactl:alsa_output.speakers",
      "mute:pactl:alsa_output.speakers",
    ]);
  });

  it("never unmutes when system output was already muted before dictation", async () => {
    const adapter = new FakeAdapter();
    adapter.mutedByTarget.set("wpctl:sink-a", true);
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read:wpctl:sink-a"]);

    await controller.restore(1);
    expect(adapter.calls).toEqual(["read:wpctl:sink-a"]);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(true);

    // A later dictation after the user unmutes starts clean.
    adapter.mutedByTarget.set("wpctl:sink-a", false);
    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });

  it("treats a device without a mute switch as a graceful no-op", async () => {
    const adapter = new FakeAdapter();
    adapter.onReadMuted = async () => ({ status: "unsupported" });
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read:wpctl:sink-a"]);
  });

  it("does not restore when setMuted(true) fails", async () => {
    const adapter = new FakeAdapter();
    adapter.setMutedResult = false;
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);
  });

  it("is idempotent for repeated mute, repeated restore, and restore without mute", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.restore(1, "pane-a");
    expect(adapter.calls).toEqual([]);

    await controller.mute(1, "pane-a");
    await controller.mute(1, "pane-a");
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    await controller.restore(1, "pane-a");
    await controller.restore(1, "pane-a");
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });

  it("tracks overlapping split panes within one window and releases all of them on releaseWindow", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1, "pane-a");
    await controller.mute(1, "pane-b");
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    // Stopping pane A must keep audio muted because pane B is still recording.
    await controller.restore(1, "pane-a");
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    // Stopping pane B now restores audio.
    await controller.restore(1, "pane-b");
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);

    // Document teardown clears all remaining claims for that window.
    adapter.calls.length = 0;
    await controller.mute(1, "pane-a");
    await controller.mute(1, "pane-b");
    await controller.releaseWindow(1);
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });

  it("ref-counts claims across windows and unmutes only after the last window restores", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1, "win-1");
    // User manually unmutes while window 1 is dictating.
    adapter.mutedByTarget.set("wpctl:sink-a", false);

    // Window 2 starts dictating: must not re-read or re-mute.
    await controller.mute(2, "win-2");
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    // Window 1 finishes: window 2 is still active so no unmute yet.
    await controller.restore(1, "win-1");
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    // Window 2 finishes: now unmute runs.
    await controller.restore(2, "win-2");
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });

  it("serializes rapid mute-then-restore so audio is never left muted", async () => {
    const readGate = deferred<OutputMuteReadResult>();
    const adapter = new FakeAdapter();
    adapter.onReadMuted = async () => readGate.promise;
    const controller = createOutputMuteController({ adapter });

    const mutePromise = controller.mute(1, "pane-a");
    const restorePromise = controller.restore(1, "pane-a");

    readGate.resolve({ status: "unmuted", target: { backend: "wpctl", deviceId: "sink-a" } });
    await Promise.all([mutePromise, restorePromise]);

    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(false);
  });

  it("restoreAll unmutes regardless of remaining window claims", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1, "pane-a");
    await controller.mute(2, "pane-b");
    await controller.restoreAll();

    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
    expect(adapter.mutedByTarget.get("wpctl:sink-a")).toBe(false);

    // Subsequent restore calls are no-ops.
    await controller.restore(1, "pane-a");
    await controller.restore(2, "pane-b");
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });

  it("routes mute_output and restore_output commands by senderWebContentsId and claimId", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.mute_output({ claimId: "pane-a" }, { senderWebContentsId: 7 });
    await handlers.mute_output({ claimId: "pane-b" }, { senderWebContentsId: 7 });
    await handlers.mute_output(undefined, { senderWebContentsId: undefined });
    await handlers.restore_output(undefined, { senderWebContentsId: undefined });
    await handlers.restore_output({ claimId: "pane-a" }, { senderWebContentsId: 7 });
    expect(adapter.calls).toEqual(["read:wpctl:sink-a", "mute:wpctl:sink-a"]);

    await handlers.restore_output({ claimId: "pane-b" }, { senderWebContentsId: 7 });
    expect(adapter.calls).toEqual([
      "read:wpctl:sink-a",
      "mute:wpctl:sink-a",
      "unmute:wpctl:sink-a",
    ]);
  });
});

describe("registerOutputMuteWindow", () => {
  it("ignores same-document and subframe navigation and calls releaseWindow on main-frame reload, crash, and destroy", () => {
    const releases: number[] = [];
    const controller: OutputMuteController = {
      mute: async () => {},
      restore: async () => {},
      releaseWindow: async (windowId) => {
        releases.push(windowId);
      },
      restoreAll: async () => {},
    };
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, controller);

    contents.emit("did-start-navigation", {}, "https://app/#hash", true, true);
    contents.emit("did-start-navigation", {}, "https://iframe.example/", false, false);
    expect(releases).toEqual([]);

    contents.emit("did-start-navigation", {}, "https://app/next", false, true);
    contents.emit("render-process-gone", {}, { reason: "crashed" });
    contents.emit("destroyed");
    expect(releases).toEqual([42, 42, 42]);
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

    const macTarget: OutputMuteTarget = { backend: "osascript", deviceId: "default" };
    expect(await adapter.readMuted()).toEqual({ status: "unmuted", target: macTarget });
    expect(await adapter.setMuted(macTarget, true)).toBe(true);
    expect(await adapter.setMuted(macTarget, false)).toBe(true);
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

  it("pins Linux wpctl mute and restore to the resolved sink ID and backend", async () => {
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

    const target: OutputMuteTarget = { backend: "wpctl", deviceId: "54" };
    expect(await adapter.readMuted()).toEqual({ status: "unmuted", target });
    expect(await adapter.setMuted(target, true)).toBe(true);
    expect(await adapter.setMuted(target, false)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "wpctl", args: ["get-volume", "54"] },
      { command: "wpctl", args: ["set-mute", "54", "1"] },
      { command: "wpctl", args: ["set-mute", "54", "0"] },
    ]);
  });

  it("falls back from wpctl to pactl when wpctl cannot pin a concrete sink ID", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "inspect") {
        return { exitCode: 1, stdout: "", stderr: "Object not found" };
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

    const target: OutputMuteTarget = { backend: "pactl", deviceId: "alsa_output.headphones" };
    expect(await adapter.readMuted()).toEqual({ status: "unmuted", target });
    expect(await adapter.setMuted(target, true)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "pactl", args: ["get-default-sink"] },
      { command: "pactl", args: ["get-sink-mute", "alsa_output.headphones"] },
      { command: "pactl", args: ["set-sink-mute", "alsa_output.headphones", "1"] },
    ]);
  });

  it("returns unsupported when neither Linux backend can pin a concrete sink ID", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "inspect") {
        return { exitCode: 0, stdout: "unparseable output\n", stderr: "" };
      }
      if (command === "pactl" && args[0] === "get-default-sink") {
        return { exitCode: 0, stdout: "@DEFAULT_SINK@\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "Mute: no\n", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
  });

  it("dispatches setMuted solely on target.backend even without a prior read", async () => {
    const fake = createFakeRunner(() => ({ exitCode: 0, stdout: "", stderr: "" }));
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    const wpctlTarget: OutputMuteTarget = { backend: "wpctl", deviceId: "54" };
    const osascriptTarget: OutputMuteTarget = {
      backend: "osascript" satisfies OutputMuteBackend,
      deviceId: "default",
    };

    expect(await adapter.setMuted(wpctlTarget, false)).toBe(true);
    expect(await adapter.setMuted(osascriptTarget, false)).toBe(false);
    expect(fake.calls).toEqual([{ command: "wpctl", args: ["set-mute", "54", "0"] }]);
  });

  it("returns unsupported on Windows until native helper lands", async () => {
    const fake = createFakeRunner(() => ({ exitCode: 0, stdout: "false\n", stderr: "" }));
    const adapter = createSystemOutputMuteAdapter({ platform: "win32", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
    expect(await adapter.setMuted({ backend: "osascript", deviceId: "default" }, true)).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});
