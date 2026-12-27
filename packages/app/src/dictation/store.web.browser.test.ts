import { describe, expect, it } from "vitest";
import {
  createDictationStoreHarness,
  dictationStatusOf,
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
    expect(drafts.get("draft:A")).toBe("hello");
    expect(atob(daemon.chunkPayloads[0].audio).length).toBeGreaterThan(0);
  });

  it("restores muted audio and frees the microphone when its track ends", async () => {
    const { store, mic, outputMute, notices, input } = createWebHarness();
    await store.start(input("A", { muteOutput: true }));
    expect(outputMute.calls).toEqual(["mute"]);
    mic.endLatestTrack();
    expect(outputMute.calls).toEqual(["mute", "restore"]);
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
});
