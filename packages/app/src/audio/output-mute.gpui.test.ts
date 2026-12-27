import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createGpuiOutputMute, type GpuiSystemOutputMuteModule } from "./output-mute.gpui";

describe("createGpuiOutputMute", () => {
  it("reports isSupported without eagerly loading the native module and coalesces rapid acquire->release", async () => {
    const calls: string[] = [];
    let loadCount = 0;
    const systemModule: GpuiSystemOutputMuteModule = {
      async muteOutput() {
        calls.push("muteOutput");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
      },
    };

    const outputMute = createGpuiOutputMute(() => {
      loadCount += 1;
      return systemModule;
    });

    expect(outputMute.isSupported).toBe(true);
    expect(loadCount).toBe(0);

    // Rapid acquire + release in the same turn coalesces to zero native calls.
    const rapid = outputMute.acquire();
    await rapid.release();
    expect(loadCount).toBe(0);
    expect(calls).toEqual([]);

    const lease1 = outputMute.acquire();
    await Promise.resolve();
    await lease1.release();

    const lease2 = outputMute.acquire();
    await Promise.resolve();
    await lease2.release();

    expect(loadCount).toBe(1);
    expect(calls).toEqual(["muteOutput", "restoreOutput", "muteOutput", "restoreOutput"]);
  });

  it("awaits native restoreOutput settlement and bounds stalls on lease.release()", async () => {
    vi.useFakeTimers();
    try {
      const restoreStarted = createDeferred<void>();
      const finishRestore = createDeferred<void>();
      let blockRestore = true;

      const outputMute = createGpuiOutputMute(
        () => ({
          async muteOutput() {},
          async restoreOutput() {
            restoreStarted.resolve();
            if (blockRestore) {
              await finishRestore.promise;
            }
          },
        }),
        { releaseTimeoutMs: 250 },
      );

      const lease = outputMute.acquire();
      await Promise.resolve();

      let settled = false;
      const releasePromise = (async () => {
        await lease.release();
        settled = true;
      })();
      await restoreStarted.promise;
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(250);
      await releasePromise;
      expect(settled).toBe(true);

      blockRestore = false;
      finishRestore.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("swallows native rejections and loader errors without stranding future leases", async () => {
    let fail = true;
    const calls: string[] = [];
    const failingCalls = createGpuiOutputMute(() => ({
      async muteOutput() {
        calls.push("muteOutput");
        if (fail) throw new Error("CoreAudio unavailable");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
        if (fail) throw new Error("CoreAudio unavailable");
      },
    }));

    const first = failingCalls.acquire();
    await Promise.resolve();
    await expect(first.release()).resolves.toBeUndefined();
    expect(calls).toEqual(["muteOutput"]);

    fail = false;
    const second = failingCalls.acquire();
    await Promise.resolve();
    await expect(second.release()).resolves.toBeUndefined();
    expect(calls).toEqual(["muteOutput", "muteOutput", "restoreOutput"]);

    const failingLoader = createGpuiOutputMute(() => {
      throw new Error("@react-native-gpui/system not linked");
    });

    expect(failingLoader.isSupported).toBe(true);
    const lease = failingLoader.acquire();
    await Promise.resolve();
    await expect(lease.release()).resolves.toBeUndefined();
  });
});
