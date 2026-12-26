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
  state: OutputMuteReadResult = { status: "unmuted" };
  calls: string[] = [];
  setMutedResult = true;
  onReadMuted?: () => Promise<OutputMuteReadResult>;
  onSetMuted?: (muted: boolean) => Promise<boolean>;

  async readMuted(): Promise<OutputMuteReadResult> {
    this.calls.push("read");
    if (this.onReadMuted) {
      return this.onReadMuted();
    }
    return this.state;
  }

  async setMuted(muted: boolean): Promise<boolean> {
    this.calls.push(muted ? "mute" : "unmute");
    if (this.onSetMuted) {
      return this.onSetMuted(muted);
    }
    if (this.setMutedResult && this.state.status !== "unsupported") {
      this.state = { status: muted ? "muted" : "unmuted" };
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
  it("mutes on first claim and restores when the claim releases", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read", "mute"]);
    expect(adapter.state).toEqual({ status: "muted" });

    await controller.restore(1);
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
    expect(adapter.state).toEqual({ status: "unmuted" });
  });

  it("never unmutes when system output was already muted before dictation", async () => {
    const adapter = new FakeAdapter();
    adapter.state = { status: "muted" };
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    expect(adapter.calls).toEqual(["read"]);

    await controller.restore(1);
    expect(adapter.calls).toEqual(["read"]);
    expect(adapter.state).toEqual({ status: "muted" });

    // A later dictation after the user unmutes starts clean.
    adapter.state = { status: "unmuted" };
    await controller.mute(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read", "read", "mute", "unmute"]);
  });

  it("treats a device without a mute switch as a graceful no-op", async () => {
    const adapter = new FakeAdapter();
    adapter.state = { status: "unsupported" };
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read"]);
  });

  it("does not restore when setMuted(true) fails", async () => {
    const adapter = new FakeAdapter();
    adapter.setMutedResult = false;
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.restore(1);

    expect(adapter.calls).toEqual(["read", "mute"]);
  });

  it("is idempotent for repeated mute, repeated restore, and restore without mute", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.restore(1);
    expect(adapter.calls).toEqual([]);

    await controller.mute(1);
    await controller.mute(1);
    expect(adapter.calls).toEqual(["read", "mute"]);

    await controller.restore(1);
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
  });

  it("ref-counts claims across windows and unmutes only after the last window restores", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    // User manually unmutes while window 1 is dictating.
    adapter.state = { status: "unmuted" };

    // Window 2 starts dictating: must not re-read or re-mute.
    await controller.mute(2);
    expect(adapter.calls).toEqual(["read", "mute"]);

    // Window 1 finishes: window 2 is still active so no unmute yet.
    await controller.restore(1);
    expect(adapter.calls).toEqual(["read", "mute"]);

    // Window 2 finishes: now unmute runs.
    await controller.restore(2);
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
  });

  it("serializes rapid mute-then-restore so audio is never left muted", async () => {
    const readGate = deferred<OutputMuteReadResult>();
    const adapter = new FakeAdapter();
    adapter.onReadMuted = async () => readGate.promise;
    const controller = createOutputMuteController({ adapter });

    const mutePromise = controller.mute(1);
    const restorePromise = controller.restore(1);

    readGate.resolve({ status: "unmuted" });
    await Promise.all([mutePromise, restorePromise]);

    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
    expect(adapter.state).toEqual({ status: "unmuted" });
  });

  it("restoreAll unmutes regardless of remaining window claims", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });

    await controller.mute(1);
    await controller.mute(2);
    await controller.restoreAll();

    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
    expect(adapter.state).toEqual({ status: "unmuted" });

    // Subsequent restore calls are no-ops.
    await controller.restore(1);
    await controller.restore(2);
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
  });

  it("routes mute_output and restore_output commands by senderWebContentsId", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.mute_output(undefined, { senderWebContentsId: 7 });
    await handlers.mute_output(undefined, { senderWebContentsId: undefined });
    await handlers.restore_output(undefined, { senderWebContentsId: undefined });
    expect(adapter.calls).toEqual(["read", "mute"]);

    await handlers.restore_output(undefined, { senderWebContentsId: 7 });
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
  });
});

describe("registerOutputMuteWindow", () => {
  it("restores on navigation, reload, render-process-gone, and destroyed", async () => {
    const adapter = new FakeAdapter();
    const controller = createOutputMuteController({ adapter });
    const contents = new FakeWebContents(42);
    registerOutputMuteWindow(contents, controller);

    // Same-document navigation must not release.
    await controller.mute(42);
    contents.emit("did-start-navigation", {}, "https://app/#hash", true, true);
    await controller.restoreAll().then(() => undefined);
    // Reset to verify each real lifecycle event individually.
    adapter.calls.length = 0;
    adapter.state = { status: "unmuted" };

    for (const emit of [
      () => contents.emit("did-start-navigation", {}, "https://app/next", false, true),
      () => contents.emit("render-process-gone", {}, { reason: "crashed" }),
    ]) {
      adapter.calls.length = 0;
      await controller.mute(42);
      emit();
      // Wait for queued restore to flush.
      await controller.restore(999);
      expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
    }

    // destroyed uses once(), test on a fresh instance.
    const destroyedContents = new FakeWebContents(43);
    registerOutputMuteWindow(destroyedContents, controller);
    adapter.calls.length = 0;
    await controller.mute(43);
    destroyedContents.emit("destroyed");
    await controller.restore(999);
    expect(adapter.calls).toEqual(["read", "mute", "unmute"]);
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

    expect(await adapter.readMuted()).toEqual({ status: "unmuted" });
    expect(await adapter.setMuted(true)).toBe(true);
    expect(await adapter.setMuted(false)).toBe(true);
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

  it("uses wpctl on Linux and pins setMuted to wpctl", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.45 [MUTED]\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "muted" });
    expect(await adapter.setMuted(false)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["get-volume", "@DEFAULT_AUDIO_SINK@"] },
      { command: "wpctl", args: ["set-mute", "@DEFAULT_AUDIO_SINK@", "0"] },
    ]);
  });

  it("falls back from wpctl to pactl on Linux when wpctl is unavailable or fails", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl") {
        return { exitCode: -1, stdout: "", stderr: "", notFound: true };
      }
      if (command === "pactl" && args[0] === "get-sink-mute") {
        return { exitCode: 0, stdout: "Mute: no\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unmuted" });
    expect(await adapter.setMuted(true)).toBe(true);
    expect(fake.calls).toEqual([
      { command: "wpctl", args: ["get-volume", "@DEFAULT_AUDIO_SINK@"] },
      { command: "pactl", args: ["get-sink-mute", "@DEFAULT_SINK@"] },
      { command: "pactl", args: ["set-sink-mute", "@DEFAULT_SINK@", "1"] },
    ]);
  });

  it("returns unsupported when neither wpctl nor pactl succeeds on Linux", async () => {
    const fake = createFakeRunner(() => ({
      exitCode: -1,
      stdout: "",
      stderr: "",
      notFound: true,
    }));
    const adapter = createSystemOutputMuteAdapter({ platform: "linux", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
    expect(await adapter.setMuted(true)).toBe(false);
  });

  it("returns unsupported on Windows until native helper lands", async () => {
    const fake = createFakeRunner(() => ({ exitCode: 0, stdout: "false\n", stderr: "" }));
    const adapter = createSystemOutputMuteAdapter({ platform: "win32", runCommand: fake.run });

    expect(await adapter.readMuted()).toEqual({ status: "unsupported" });
    expect(await adapter.setMuted(true)).toBe(false);
    expect(fake.calls).toEqual([]);
  });
});
