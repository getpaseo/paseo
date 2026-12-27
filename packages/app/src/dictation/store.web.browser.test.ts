import { describe, expect, it } from "vitest";
import type { OutputMute } from "@/audio/output-mute";
import {
  createDictationStoreHarness,
  dictationStatusOf,
  whenDictationStatus,
} from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import {
  installSyntheticMicrophone,
  type SyntheticMicrophone,
} from "@/test-utils/synthetic-microphone";
import { createDictationAudioSource } from "./audio-source";
import { selectDictation, type DictationStore } from "./store";

function createWebHarness(daemon = createFakeDictationDaemon()) {
  const mic = installSyntheticMicrophone();
  const muteEvents: string[] = [];
  const outputMute: OutputMute = {
    isSupported: true,
    acquire() {
      const [track] = mic.openedStreams.at(-1)!.getAudioTracks();
      muteEvents.push("mute");
      return { release: () => muteEvents.push(`unmute with the microphone ${track.readyState}`) };
    },
  };
  const harness = createDictationStoreHarness(daemon, {
    createAudioSource: createDictationAudioSource,
    outputMute,
  });
  return { ...harness, mic, daemon, muteEvents };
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

  it.each<[string, (store: DictationStore, mic: SyntheticMicrophone) => Promise<void> | void]>([
    ["is confirmed", (store) => store.confirm("A", { autoSend: false })],
    ["is cancelled", (store) => store.cancel("A")],
    ["loses its microphone", (_store, mic) => mic.endLatestTrack()],
  ])(
    "mutes once audio flows and unmutes before the microphone closes when it %s",
    async (_label, end) => {
      const { store, mic, muteEvents, input } = createWebHarness();
      await store.start(input("A", { muteOutput: true }));
      mic.deliverPcmFrame({ fill: 0 });
      expect(muteEvents).toEqual([]);
      mic.deliverPcmFrame();
      expect(muteEvents).toEqual(["mute"]);
      await end(store, mic);
      expect(muteEvents).toEqual(["mute", "unmute with the microphone live"]);
      expect(store.getState().activeCaptureTargetKey).toBeNull();
    },
  );

  it("never mutes when it is cancelled while the microphone opens", async () => {
    const { store, mic, muteEvents, input } = createWebHarness();
    const permission = mic.holdNextPermission();
    const started = store.start(input("A", { muteOutput: true }));
    const cancelled = store.cancel("A");
    permission.release();
    await Promise.all([started, cancelled]);
    expect(muteEvents).toEqual([]);
  });

  it("reports an interruption when its track ends", async () => {
    const { store, mic, notices, input } = createWebHarness();
    await store.start(input("A"));
    mic.endLatestTrack();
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
