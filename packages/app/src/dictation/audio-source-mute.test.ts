import { describe, expect, it } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import { createDictationMuteController } from "./audio-source-mute";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeOutputMute(isSupported = true): OutputMute & {
  calls: Array<"mute" | "restore">;
  pendingMute: ReturnType<typeof deferred<void>> | null;
} {
  const calls: Array<"mute" | "restore"> = [];
  const fake = {
    isSupported,
    calls,
    pendingMute: null as ReturnType<typeof deferred<void>> | null,
    async mute() {
      calls.push("mute");
      if (fake.pendingMute) {
        await fake.pendingMute.promise;
      }
    },
    async restore() {
      calls.push("restore");
    },
  };
  return fake;
}

describe("createDictationMuteController", () => {
  it("calls mute without awaiting it so microphone start is never delayed", async () => {
    const outputMute = createFakeOutputMute(true);
    outputMute.pendingMute = deferred<void>();
    const events: string[] = [];
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    await controller.start(async () => {
      events.push("mic-started");
    });

    expect(events).toEqual(["mic-started"]);
    expect(outputMute.calls).toEqual(["mute"]);

    outputMute.pendingMute.resolve();
  });

  it("restores immediately when microphone start fails", async () => {
    const outputMute = createFakeOutputMute(true);
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    await expect(
      controller.start(async () => {
        throw new Error("permission denied");
      }),
    ).rejects.toThrow("permission denied");

    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("restores once on stop even when stop fails or is called repeatedly", async () => {
    const outputMute = createFakeOutputMute(true);
    const events: string[] = [];
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    await controller.start(async () => {});
    await controller.stop(async () => {
      events.push("mic-stopped");
    });
    await controller.stop(async () => {});

    expect(events).toEqual(["mic-stopped"]);
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    await controller.start(async () => {});
    await expect(
      controller.stop(async () => {
        throw new Error("stop failed");
      }),
    ).rejects.toThrow("stop failed");
    expect(outputMute.calls).toEqual(["mute", "restore", "mute", "restore"]);
  });

  it("restores before invoking the interruption callback", async () => {
    const outputMute = createFakeOutputMute(true);
    const events: string[] = [];
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    await controller.start(async () => {});
    controller.handleInterruption(() => {
      events.push(`interrupted:${outputMute.calls.join(",")}`);
    });

    expect(events).toEqual(["interrupted:mute,restore"]);
  });

  it("still restores if the setting is turned off mid-recording", async () => {
    const outputMute = createFakeOutputMute(true);
    let enabled = true;
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => enabled,
    });

    await controller.start(async () => {});
    enabled = false;
    await controller.stop(async () => {});

    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("skips mute and restore when the setting is disabled or unsupported", async () => {
    const disabledMute = createFakeOutputMute(true);
    const disabled = createDictationMuteController({
      outputMute: disabledMute,
      isEnabled: () => false,
    });
    await disabled.start(async () => {});
    await disabled.stop(async () => {});
    expect(disabledMute.calls).toEqual([]);

    const unsupportedMute = createFakeOutputMute(false);
    const unsupported = createDictationMuteController({
      outputMute: unsupportedMute,
      isEnabled: () => true,
    });
    await unsupported.start(async () => {});
    await unsupported.stop(async () => {});
    expect(unsupportedMute.calls).toEqual([]);
  });

  it("does not release a new recording's mute when an abandoned recording's stop finishes late", async () => {
    const outputMute = createFakeOutputMute(true);
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    await controller.start(async () => {});
    const stopAGate = deferred<void>();
    const stopA = controller.stop(() => stopAGate.promise);

    // abandon() releases recording A immediately while its stopMicrophone() is still pending.
    controller.release();
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // Recording B starts on the same hook before A finishes tearing down.
    await controller.start(async () => {});
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    // Recording A's stop now completes; it must not release Recording B's claim.
    stopAGate.resolve();
    await stopA;
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    // Stopping Recording B balances mute/restore cleanly.
    await controller.stop(async () => {});
    expect(outputMute.calls).toEqual(["mute", "restore", "mute", "restore"]);
  });

  it("does not release a new recording's mute when an abandoned recording's start fails late", async () => {
    const outputMute = createFakeOutputMute(true);
    const controller = createDictationMuteController({
      outputMute,
      isEnabled: () => true,
    });

    const startAGate = deferred<void>();
    const startA = controller.start(() => startAGate.promise);

    controller.release();
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    await controller.start(async () => {});
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    startAGate.reject(new Error("abandoned mic failure"));
    await expect(startA).rejects.toThrow("abandoned mic failure");
    expect(outputMute.calls).toEqual(["mute", "restore", "mute"]);

    await controller.stop(async () => {});
    expect(outputMute.calls).toEqual(["mute", "restore", "mute", "restore"]);
  });
});
