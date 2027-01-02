import { describe, expect, it, vi } from "vitest";
import { microphoneOwners } from "@/audio/microphone-owners";
import { createElectronOutputMute } from "@/audio/output-mute.electron";
import { createDeferred } from "@/test-utils/deferred";
import {
  createDictationStoreHarness,
  dictationStatusOf,
  dictationTarget,
  openComposer,
  whenDictationStatus,
} from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import { installSyntheticMicrophone } from "@/test-utils/synthetic-microphone";
import { createDictationAudioSource } from "./audio-source";
import { selectDictation } from "./store";

function createWebHarness(daemon = createFakeDictationDaemon()) {
  const mic = installSyntheticMicrophone();
  const harness = createDictationStoreHarness(daemon, {
    createAudioSource: createDictationAudioSource,
  });
  return { ...harness, mic, daemon };
}

describe("dictation with the browser's microphone", () => {
  it("transcribes what the microphone captured", async () => {
    const { store, mic, daemon, drafts, input } = createWebHarness(
      createFakeDictationDaemon({
        finishDictationStream: async (dictationId) => ({ dictationId, text: "hello" }),
      }),
    );
    await store.start(input("A"));
    mic.deliverPcmFrame();
    expect(selectDictation(store.getState(), "A").volume).toBeGreaterThan(0);
    await store.confirm("A", { autoSend: false });
    await whenDictationStatus(store, "A", "idle");
    expect(drafts.get("A")).toBe("hello");
    expect(atob(daemon.chunkPayloads[0].audio).length).toBeGreaterThan(0);
  });

  it("mutes only after first audio frame and restores muted audio when its track ends", async () => {
    const { store, mic, outputMute, notices, input } = createWebHarness();
    await store.start(input("A", { muteOutput: true }));
    expect(outputMute.calls).toEqual([]);
    mic.deliverPcmFrame();
    expect(outputMute.calls).toEqual(["acquire"]);
    mic.endLatestTrack();
    expect(outputMute.calls).toEqual(["acquire", "release"]);
    expect(notices).toEqual([{ kind: "interrupted" }]);
    expect(store.getState().activeCaptureTargetKey).toBeNull();
  });

  it("does not carry a cancelled recording's audio into the next target's", async () => {
    const { store, mic, daemon, input } = createWebHarness();
    await store.start(input("A"));
    mic.deliverPcmFrame();
    const closing = mic.holdNextClose();
    const cancelled = store.cancel("A");
    await closing.started;
    expect(store.getState().activeCaptureTargetKey).toBe("A");
    closing.release();
    await cancelled;

    await store.start(input("B"));
    expect(dictationStatusOf(store, "B")).toBe("recording");
    expect(daemon.chunks).toEqual([]);
    await store.cancel("B");
  });

  it("stops a plugin recording on start and gives the microphone back however dictation ends", async () => {
    const { store, mic, input } = createWebHarness(
      createFakeDictationDaemon({
        finishDictationStream: async (dictationId) => ({ dictationId, text: "hello" }),
      }),
    );
    const pluginCanRecord = () => {
      const claim = microphoneOwners.claimForPlugin(async () => undefined);
      claim?.release();
      return claim !== null;
    };

    // 1. Dictation takes the microphone from a running plugin recording; cancel gives it back.
    let pluginStops = 0;
    expect(
      microphoneOwners.claimForPlugin(async () => {
        pluginStops += 1;
      }),
    ).not.toBeNull();
    await store.start(input("A"));
    expect(pluginStops).toBe(1);
    expect(pluginCanRecord()).toBe(false);
    await store.cancel("A");
    expect(pluginCanRecord()).toBe(true);

    // 2. The microphone goes away while dictating (e.g. USB unplug).
    await store.start(input("A"));
    expect(pluginCanRecord()).toBe(false);
    mic.endLatestTrack();
    await vi.waitFor(() => expect(pluginCanRecord()).toBe(true));

    // 3. Dictation keeps the microphone after its composer closes, until it is finished.
    const composer = openComposer(store, dictationTarget("B"));
    await store.start(input("B"));
    mic.deliverPcmFrame();
    composer.close();
    expect(dictationStatusOf(store, "B")).toBe("recording");
    expect(pluginCanRecord()).toBe(false);
    await store.confirm("B", { autoSend: false });
    expect(pluginCanRecord()).toBe(true);
    await whenDictationStatus(store, "B", "idle");
  });

  it("awaits async Electron unmute IPC before track.stop() and bounds stalls so teardown never hangs", async () => {
    const events: string[] = [];
    let muteDispatched = createDeferred<void>();
    const unmuteStarted = createDeferred<void>();
    const finishUnmute = createDeferred<void>();
    let stallUnmute = false;

    const electronOutputMute = createElectronOutputMute({
      getPlatform: () => "darwin",
      releaseTimeoutMs: 50,
      invoke: async (_command, args) => {
        events.push(`ipc:${args.muted}`);
        if (args.muted) {
          muteDispatched.resolve();
          return;
        }
        unmuteStarted.resolve();
        if (stallUnmute) {
          await new Promise<void>(() => {});
        }
        await finishUnmute.promise;
        events.push("ipc:unmuted");
      },
    });

    const mic = installSyntheticMicrophone();
    mic.onTrackStop(() => events.push("track:stop"));
    const { store, input } = createDictationStoreHarness(createFakeDictationDaemon(), {
      createAudioSource: createDictationAudioSource,
      outputMute: electronOutputMute,
    });

    await store.start(input("A", { muteOutput: true }));
    expect(events).toEqual([]);

    const track = mic.openedStreams[0].getAudioTracks()[0];
    mic.deliverPcmFrame();
    await muteDispatched.promise;
    expect(events).toEqual(["ipc:true"]);

    const confirmPromise = store.confirm("A", { autoSend: false });
    await unmuteStarted.promise;
    expect(track.readyState).toBe("live");
    expect(events).toEqual(["ipc:true", "ipc:false"]);

    finishUnmute.resolve();
    await confirmPromise;
    expect(track.readyState).toBe("ended");
    expect(events).toEqual(["ipc:true", "ipc:false", "ipc:unmuted", "track:stop"]);

    // When OS audio hangs, the bounded cap still lets cancel() close the mic track cleanly.
    vi.useFakeTimers();
    try {
      stallUnmute = true;
      muteDispatched = createDeferred<void>();
      await store.start(input("B", { muteOutput: true }));
      const stalledTrack = mic.openedStreams[1].getAudioTracks()[0];
      mic.deliverPcmFrame();
      await muteDispatched.promise;

      const cancelPromise = store.cancel("B");
      await vi.advanceTimersByTimeAsync(50);
      await cancelPromise;
      expect(stalledTrack.readyState).toBe("ended");
    } finally {
      vi.useRealTimers();
    }
  });
});
