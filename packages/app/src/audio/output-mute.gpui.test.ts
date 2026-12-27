import { describe, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createGpuiOutputMute } from "./output-mute.gpui";

function createSystem() {
  const calls: string[] = [];
  const waiters: Array<() => void> = [];
  let respond = async (): Promise<void> => {};
  let loads = 0;
  const record = (name: string) => {
    calls.push(name);
    for (const wake of waiters.splice(0)) wake();
    return respond();
  };
  return {
    calls,
    loads: () => loads,
    load: () => {
      loads += 1;
      return {
        muteOutput: () => record("muteOutput"),
        restoreOutput: () => record("restoreOutput"),
      };
    },
    respondWith: (next: () => Promise<void>) => {
      respond = next;
    },
    nextCall: () => new Promise<void>((resolve) => waiters.push(resolve)),
  };
}

describe("createGpuiOutputMute", () => {
  it("loads the native module on first use and holds one native mute across overlapping leases", async () => {
    const system = createSystem();
    const outputMute = createGpuiOutputMute(system.load);
    expect(outputMute.isSupported).toBe(true);
    expect(system.loads()).toBe(0);

    let call = system.nextCall();
    const first = outputMute.acquire();
    const second = outputMute.acquire();
    await call;
    first.release();
    first.release();
    call = system.nextCall();
    second.release();
    await call;

    call = system.nextCall();
    outputMute.acquire();
    await call;
    expect(system.calls).toEqual(["muteOutput", "restoreOutput", "muteOutput"]);
    expect(system.loads()).toBe(1);
  });

  it("makes no native call for a lease released at once, and restores one released mid-mute", async () => {
    const system = createSystem();
    const outputMute = createGpuiOutputMute(system.load);
    outputMute.acquire().release();

    const muting = createDeferred<void>();
    system.respondWith(() => muting.promise);
    let call = system.nextCall();
    const lease = outputMute.acquire();
    await call;
    expect(system.calls).toEqual(["muteOutput"]);

    lease.release();
    call = system.nextCall();
    muting.resolve();
    await call;
    expect(system.calls).toEqual(["muteOutput", "restoreOutput"]);
  });

  it("survives native rejections and a module that cannot load", async () => {
    const system = createSystem();
    const outputMute = createGpuiOutputMute(system.load);
    system.respondWith(async () => {
      throw new Error("CoreAudio unavailable");
    });
    let call = system.nextCall();
    outputMute.acquire().release();
    outputMute.acquire();
    await call;

    system.respondWith(async () => {});
    call = system.nextCall();
    outputMute.acquire();
    await call;
    expect(system.calls).toEqual(["muteOutput", "muteOutput"]);
  });

  it("survives a module that cannot load, and mutes once it can", async () => {
    const system = createSystem();
    const failedLoad = createDeferred<void>();
    let isLinked = false;
    const outputMute = createGpuiOutputMute(() => {
      if (isLinked) return system.load();
      failedLoad.resolve();
      throw new Error("@react-native-gpui/system not linked");
    });
    expect(outputMute.isSupported).toBe(true);
    outputMute.acquire();
    await failedLoad.promise;

    isLinked = true;
    const call = system.nextCall();
    outputMute.acquire();
    await call;
    expect(system.calls).toEqual(["muteOutput"]);
  });
});
