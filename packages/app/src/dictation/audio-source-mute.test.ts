import { describe, expect, it } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import { createDictationMuteGuard } from "./audio-source-mute";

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

describe("createDictationMuteGuard", () => {
  it("calls mute without awaiting it so microphone start is never delayed", async () => {
    const outputMute = createFakeOutputMute(true);
    outputMute.pendingMute = deferred<void>();
    const events: string[] = [];
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => true,
    });

    await guard.start(async () => {
      events.push("mic-started");
    });

    expect(events).toEqual(["mic-started"]);
    expect(outputMute.calls).toEqual(["mute"]);

    outputMute.pendingMute.resolve();
  });

  it("restores immediately when microphone start fails", async () => {
    const outputMute = createFakeOutputMute(true);
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => true,
    });

    await expect(
      guard.start(async () => {
        throw new Error("permission denied");
      }),
    ).rejects.toThrow("permission denied");

    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("restores once on stop, abandon, or interruption", async () => {
    const outputMute = createFakeOutputMute(true);
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => true,
    });

    // stop path
    await guard.start(async () => {});
    guard.restore();
    guard.restore();
    expect(outputMute.calls).toEqual(["mute", "restore"]);

    // interruption path
    outputMute.calls.length = 0;
    await guard.start(async () => {});
    guard.restore();
    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("still restores if the setting is turned off mid-recording", async () => {
    const outputMute = createFakeOutputMute(true);
    let enabled = true;
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => enabled,
    });

    await guard.start(async () => {});
    enabled = false;
    guard.restore();

    expect(outputMute.calls).toEqual(["mute", "restore"]);
  });

  it("skips mute and restore when the setting is disabled", async () => {
    const outputMute = createFakeOutputMute(true);
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => false,
    });

    await guard.start(async () => {});
    guard.restore();

    expect(outputMute.calls).toEqual([]);
  });

  it("skips mute and restore when the platform does not support output mute", async () => {
    const outputMute = createFakeOutputMute(false);
    const guard = createDictationMuteGuard({
      outputMute,
      isEnabled: () => true,
    });

    await guard.start(async () => {});
    guard.restore();

    expect(outputMute.calls).toEqual([]);
  });
});
