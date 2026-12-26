import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import {
  createOutputMuteCommandHandlers,
  createOutputMuteController,
  createSystemOutputMutePlatform,
  registerOutputMuteWindow,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type OutputMuteController,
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

class FakePlatform implements OutputMutePlatform {
  calls: string[] = [];
  muted = false;
  shouldMute = true;
  restoreThrows = false;
  onMuteIfUnmuted?: () => Promise<OutputMuteRestore | null>;

  async muteIfUnmuted(): Promise<OutputMuteRestore | null> {
    this.calls.push("muteIfUnmuted");
    if (this.onMuteIfUnmuted) {
      return this.onMuteIfUnmuted();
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

  it("never unmutes when system output was already muted or unsupported", async () => {
    const platform = new FakePlatform();
    platform.muted = true;
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);
    expect(platform.muted).toBe(true);

    // After the user manually unmutes, a later dictation mutes and restores normally.
    platform.muted = false;
    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "muteIfUnmuted", "restore"]);
    expect(platform.muted).toBe(false);
  });

  it("is idempotent for repeated mute, repeated restore, and restore without mute", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.restore(1);
    expect(platform.calls).toEqual([]);

    await controller.mute(1);
    await controller.mute(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    await controller.restore(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("ref-counts across windows and never re-mutes if the user unmuted mid-dictation", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    // User manually unmutes while window 1 is dictating.
    platform.muted = false;

    // Window 2 joins: must not re-mute.
    await controller.mute(2);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    // Window 1 finishes: window 2 is still active so no restore yet.
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    // Window 2 finishes: now restore runs.
    await controller.restore(2);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("serializes rapid mute-then-restore so audio is never left muted", async () => {
    const muteGate = deferred<OutputMuteRestore | null>();
    const platform = new FakePlatform();
    platform.onMuteIfUnmuted = () => muteGate.promise;
    const controller = createOutputMuteController({ platform });

    const mutePromise = controller.mute(1);
    const restorePromise = controller.restore(1);

    muteGate.resolve(async () => {
      platform.calls.push("restore");
      platform.muted = false;
    });
    await Promise.all([mutePromise, restorePromise]);

    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("clears restore ownership on best-effort failure without poisoning later recordings", async () => {
    const platform = new FakePlatform();
    platform.restoreThrows = true;
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);

    // Subsequent recording works cleanly after the failed restore.
    platform.restoreThrows = false;
    platform.muted = false;
    await controller.mute(1);
    await controller.restore(1);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore", "muteIfUnmuted", "restore"]);
  });

  it("restoreAll unmutes regardless of remaining window claims", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });

    await controller.mute(1);
    await controller.mute(2);
    await controller.restoreAll();
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
    expect(platform.muted).toBe(false);

    // Subsequent window restores are no-ops.
    await controller.restore(1);
    await controller.restore(2);
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });

  it("routes arg-less mute_output and restore_output commands by senderWebContentsId", async () => {
    const platform = new FakePlatform();
    const controller = createOutputMuteController({ platform });
    const handlers = createOutputMuteCommandHandlers({ controller });

    await handlers.mute_output(undefined, { senderWebContentsId: 7 });
    await handlers.mute_output(undefined, { senderWebContentsId: undefined });
    await handlers.restore_output(undefined, { senderWebContentsId: undefined });
    expect(platform.calls).toEqual(["muteIfUnmuted"]);

    await handlers.restore_output(undefined, { senderWebContentsId: 7 });
    expect(platform.calls).toEqual(["muteIfUnmuted", "restore"]);
  });
});

describe("registerOutputMuteWindow", () => {
  it("ignores same-document and subframe navigation and restores on main-frame reload, crash, and destroy", () => {
    const releases: number[] = [];
    const controller: OutputMuteController = {
      mute: async () => {},
      restore: async (windowId) => {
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

describe("createSystemOutputMutePlatform", () => {
  it("mutes macOS in a single osascript invocation and returns a restore callback", async () => {
    const fake = createFakeRunner((_cmd, args) => {
      if (args.includes('return "muted"')) {
        return { exitCode: 0, stdout: "muted\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({ platform: "darwin", runCommand: fake.run });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].command).toBe("osascript");
    expect(fake.calls[0].options.env.LC_ALL).toBe("C");

    await restore!();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].command).toBe("osascript");
    expect(fake.calls[1].args).toEqual(["-e", "set volume output muted false"]);
  });

  it("returns null on macOS when output is already muted or has no mute switch", async () => {
    const alreadyMuted = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: createFakeRunner(() => ({ exitCode: 0, stdout: "\n", stderr: "" })).run,
    });
    expect(await alreadyMuted.muteIfUnmuted()).toBeNull();

    const failed = createSystemOutputMutePlatform({
      platform: "darwin",
      runCommand: createFakeRunner(() => ({ exitCode: 1, stdout: "", stderr: "error" })).run,
    });
    expect(await failed.muteIfUnmuted()).toBeNull();
  });

  it("pins Linux wpctl restore to the resolved sink ID and sets LC_ALL=C", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "inspect") {
        return { exitCode: 0, stdout: "id 54, type PipeWire:Interface:Node\n", stderr: "" };
      }
      if (command === "wpctl" && args[0] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.45\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: fake.run });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    await restore!();

    expect(fake.calls.map(({ command, args }) => ({ command, args }))).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "wpctl", args: ["get-volume", "54"] },
      { command: "wpctl", args: ["set-mute", "54", "1"] },
      { command: "wpctl", args: ["set-mute", "54", "0"] },
    ]);
    for (const call of fake.calls) {
      expect(call.options.env.LC_ALL).toBe("C");
    }
  });

  it("does not fall back to pactl when wpctl reports the sink is already muted", async () => {
    const fake = createFakeRunner((command, args) => {
      if (command === "wpctl" && args[0] === "inspect") {
        return { exitCode: 0, stdout: "id 54, type PipeWire:Interface:Node\n", stderr: "" };
      }
      if (command === "wpctl" && args[0] === "get-volume") {
        return { exitCode: 0, stdout: "Volume: 0.45 [MUTED]\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "Mute: no\n", stderr: "" };
    });
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: fake.run });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(fake.calls.map((c) => c.command)).toEqual(["wpctl", "wpctl"]);
  });

  it("falls back to pactl with LC_ALL=C, anchored Mute parsing, and pinned sink name", async () => {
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
    const platform = createSystemOutputMutePlatform({ platform: "linux", runCommand: fake.run });

    const restore = await platform.muteIfUnmuted();
    expect(restore).not.toBeNull();
    await restore!();

    expect(fake.calls.map(({ command, args }) => ({ command, args }))).toEqual([
      { command: "wpctl", args: ["inspect", "@DEFAULT_AUDIO_SINK@"] },
      { command: "pactl", args: ["get-default-sink"] },
      { command: "pactl", args: ["get-sink-mute", "alsa_output.headphones"] },
      { command: "pactl", args: ["set-sink-mute", "alsa_output.headphones", "1"] },
      { command: "pactl", args: ["set-sink-mute", "alsa_output.headphones", "0"] },
    ]);
    for (const call of fake.calls) {
      expect(call.options.env.LC_ALL).toBe("C");
    }
  });

  it("rejects unanchored pactl output and unpinnable Linux sinks", async () => {
    const unanchored = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: createFakeRunner((command, args) => {
        if (command === "wpctl") {
          return { exitCode: -1, stdout: "", stderr: "", notFound: true };
        }
        if (command === "pactl" && args[0] === "get-default-sink") {
          return { exitCode: 0, stdout: "alsa_output.headphones\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "Failure: No such entity\n", stderr: "" };
      }).run,
    });
    expect(await unanchored.muteIfUnmuted()).toBeNull();

    const unpinnable = createSystemOutputMutePlatform({
      platform: "linux",
      runCommand: createFakeRunner((command, args) => {
        if (command === "wpctl" && args[0] === "inspect") {
          return { exitCode: 0, stdout: "unparseable output\n", stderr: "" };
        }
        if (command === "pactl" && args[0] === "get-default-sink") {
          return { exitCode: 0, stdout: "@DEFAULT_SINK@\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "Mute: no\n", stderr: "" };
      }).run,
    });
    expect(await unpinnable.muteIfUnmuted()).toBeNull();
  });

  it("returns null on Windows without invoking any OS command", async () => {
    const fake = createFakeRunner(() => ({ exitCode: 0, stdout: "muted\n", stderr: "" }));
    const platform = createSystemOutputMutePlatform({ platform: "win32", runCommand: fake.run });

    expect(await platform.muteIfUnmuted()).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});
