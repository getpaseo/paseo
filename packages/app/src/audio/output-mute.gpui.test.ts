import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createGpuiOutputMute, type GpuiSystemOutputMuteModule } from "./output-mute.gpui";

describe("createGpuiOutputMute", () => {
  it("reports isSupported without eagerly loading the native module and pairs mute/restore across overlapping leases", async () => {
    const calls: string[] = [];
    let loadCount = 0;
    let muteDispatched = createDeferred<void>();
    const systemModule: GpuiSystemOutputMuteModule = {
      async muteOutput() {
        calls.push("muteOutput");
        muteDispatched.resolve();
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

    const lease1 = outputMute.acquire();
    const overlapping = outputMute.acquire();
    await muteDispatched.promise;
    await lease1.release();
    expect(calls).toEqual(["muteOutput"]);
    await overlapping.release();
    expect(calls).toEqual(["muteOutput", "restoreOutput"]);

    muteDispatched = createDeferred<void>();
    const lease2 = outputMute.acquire();
    await muteDispatched.promise;
    await lease2.release();

    expect(loadCount).toBe(1);
    expect(calls).toEqual(["muteOutput", "restoreOutput", "muteOutput", "restoreOutput"]);
  });

  it("awaits native restoreOutput settlement and bounds stalls on lease.release()", async () => {
    vi.useFakeTimers();
    try {
      const muteDispatched = createDeferred<void>();
      const restoreStarted = createDeferred<void>();
      const finishRestore = createDeferred<void>();

      const outputMute = createGpuiOutputMute(
        () => ({
          async muteOutput() {
            muteDispatched.resolve();
          },
          async restoreOutput() {
            restoreStarted.resolve();
            await finishRestore.promise;
          },
        }),
        { releaseTimeoutMs: 250 },
      );

      const lease = outputMute.acquire();
      await muteDispatched.promise;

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

      finishRestore.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("swallows native rejections and loader errors without stranding future leases", async () => {
    let fail = true;
    const calls: string[] = [];
    let muteDispatched = createDeferred<void>();
    const failingCalls = createGpuiOutputMute(() => ({
      async muteOutput() {
        calls.push("muteOutput");
        muteDispatched.resolve();
        if (fail) throw new Error("CoreAudio unavailable");
      },
      async restoreOutput() {
        calls.push("restoreOutput");
        if (fail) throw new Error("CoreAudio unavailable");
      },
    }));

    const first = failingCalls.acquire();
    await muteDispatched.promise;
    await expect(first.release()).resolves.toBeUndefined();
    expect(calls).toEqual(["muteOutput", "restoreOutput"]);

    fail = false;
    muteDispatched = createDeferred<void>();
    const second = failingCalls.acquire();
    await muteDispatched.promise;
    await expect(second.release()).resolves.toBeUndefined();
    expect(calls).toEqual(["muteOutput", "restoreOutput", "muteOutput", "restoreOutput"]);

    const failingLoader = createGpuiOutputMute(() => {
      throw new Error("@react-native-gpui/system not linked");
    });

    expect(failingLoader.isSupported).toBe(true);
    const lease = failingLoader.acquire();
    await expect(lease.release()).resolves.toBeUndefined();
  });
});
