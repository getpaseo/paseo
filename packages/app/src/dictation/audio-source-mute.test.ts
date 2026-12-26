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

  it("issues distinct claimIds for overlapping recordings and restores each matching claim", async () => {
    const events: Array<{ op: "mute" | "restore"; claimId: string | undefined }> = [];
    const outputMute: OutputMute = {
      isSupported: true,
      async mute(claimId) {
        events.push({ op: "mute", claimId });
      },
      async restore(claimId) {
        events.push({ op: "restore", claimId });
      },
    };
    const paneA = createDictationMuteController({ outputMute, isEnabled: () => true });
    const paneB = createDictationMuteController({ outputMute, isEnabled: () => true });

    await paneA.start(async () => {});
    await paneB.start(async () => {});
    await paneA.stop(async () => {});
    await paneB.stop(async () => {});

    expect(events).toHaveLength(4);
    expect(events[0].claimId).toBeTruthy();
    expect(events[1].claimId).toBeTruthy();
    expect(events[0].claimId).not.toBe(events[1].claimId);
    expect(events[2]).toEqual({ op: "restore", claimId: events[0].claimId });
    expect(events[3]).toEqual({ op: "restore", claimId: events[1].claimId });
  });
});
