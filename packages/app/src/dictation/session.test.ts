import { DictationStreamError } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import {
  createDictationStoreHarness,
  dictationStatusOf,
  whenDictationStatus,
} from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { selectDictation } from "./store";

const PCM = new Uint8Array([1, 2, 3, 4]);

describe("one dictation, through the store", () => {
  it("keeps recording and loses no audio when the host's stream times out around confirm", async () => {
    const hungStart = createDeferred<void>();
    let starts = 0;
    const daemon = createFakeDictationDaemon({
      startDictationStream: () => {
        starts += 1;
        return starts === 1 ? hungStart.promise : Promise.resolve();
      },
      finishDictationStream: async (dictationId) => ({ dictationId, text: "survived" }),
    });
    const { store, microphone, drafts, input } = createDictationStoreHarness(daemon);
    // Audio that arrives while the microphone is still opening belongs to the recording.
    microphone.setNextStart(async () => microphone.emitPcm(PCM));
    await store.start(input("A"));
    await daemon.waitFor(() => daemon.started.length === 1);
    expect(dictationStatusOf(store, "A")).toBe("recording");

    microphone.emitPcm(new Uint8Array([5, 6, 7, 8]));
    await store.confirm("A", { autoSend: false });
    hungStart.reject(new DictationStreamError("Timed out starting", { retryable: true }));
    await whenDictationStatus(store, "A", "idle");

    expect(drafts.get("draft:A")).toBe("survived");
    expect(daemon.cancelled).toEqual([daemon.started[0]]);
    const replayed = daemon.chunkPayloads.filter((c) => c.dictationId === daemon.started[1]);
    expect(replayed.map((c) => c.seq)).toEqual([0, 1]);
  });

  it("replays the same audio after the host rejects a chunk mid-recording", async () => {
    let rejected = false;
    const daemon = createFakeDictationDaemon({
      sendDictationStreamChunk: () => {
        if (rejected) return Promise.resolve();
        rejected = true;
        return Promise.reject(new Error("Socket stalled"));
      },
      finishDictationStream: async (dictationId) => ({ dictationId, text: "recovered" }),
    });
    const { store, microphone, drafts, input } = createDictationStoreHarness(daemon);
    await store.start(input("A"));
    await daemon.waitFor(() => daemon.started.length === 1);
    microphone.emitPcm(PCM);
    await daemon.waitFor(() => daemon.cancelled.length === 1);
    expect(dictationStatusOf(store, "A")).toBe("recording");

    await store.confirm("A", { autoSend: false });
    await whenDictationStatus(store, "A", "idle");
    expect(drafts.get("draft:A")).toBe("recovered");
    const payloads = daemon.chunkPayloads.map((c) => c.audio);
    expect(payloads).toEqual([payloads[0], payloads[0]]);
  });

  it("keeps an interruption that arrives while the microphone is still closing", async () => {
    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => ({ dictationId, text: "recovered" }),
    });
    const { store, microphone, notices, drafts, input } = createDictationStoreHarness(daemon);
    await store.start(input("A"));
    microphone.emitPcm(PCM);
    const closing = createDeferred<void>();
    microphone.setNextStop(() => closing.promise);
    const confirmed = store.confirm("A", { autoSend: false });

    microphone.triggerInterruption();
    expect(dictationStatusOf(store, "A")).toBe("failed");
    closing.resolve();
    await confirmed;
    expect(dictationStatusOf(store, "A")).toBe("failed");
    expect(daemon.finishing).toEqual([]);

    store.retry("A");
    await whenDictationStatus(store, "A", "idle");
    expect(drafts.get("draft:A")).toBe("recovered");
    expect(notices).toEqual([{ kind: "interrupted" }]);
  });

  it("closes an interrupted recording that holds no audio", async () => {
    const { store, microphone, notices, input } = createDictationStoreHarness(
      createFakeDictationDaemon(),
    );
    await store.start(input("A"));
    microphone.triggerInterruption();
    expect(store.getState().sessionsByTargetKey).toEqual({});
    expect(notices).toEqual([{ kind: "interrupted" }]);
  });

  it("offers Save only once the recording waits on something, and saving changes nothing", async () => {
    const answer = createDeferred<{ dictationId: string; text: string }>();
    let finishes = 0;
    const daemon = createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => {
        finishes += 1;
        if (finishes === 1) return answer.promise;
        return { dictationId, text: finishes === 2 ? "" : "after save" };
      },
    });
    const { store, microphone, savedFiles, drafts, input } = createDictationStoreHarness(daemon);
    const canSave = () => selectDictation(store.getState(), "A").canSaveRecording;

    await store.start(input("A"));
    microphone.emitPcm(new Uint8Array(new Int16Array([10, -20, 30]).buffer));
    microphone.emitPcm(new Uint8Array(new Int16Array([40, -50]).buffer));
    expect(canSave()).toBe(false);
    microphone.setPaused(true);
    expect(dictationStatusOf(store, "A")).toBe("paused");
    expect(canSave()).toBe(false);
    microphone.setPaused(false);

    await store.confirm("A", { autoSend: false });
    await daemon.waitFor(() => daemon.finishing.length === 1);
    expect(canSave()).toBe(false);
    await store.saveRecording("A");
    expect(savedFiles).toEqual([]);

    daemon.setConnected(false);
    expect(canSave()).toBe(true);
    await store.saveRecording("A");
    expect(savedFiles[0].mimeType).toBe("audio/wav");
    expect(savedFiles[0].fileName).toMatch(/^dictation-\d{4}-\d{2}-\d{2}-\d{6}\.wav$/);
    const wav = await new Blob([...savedFiles[0].parts] as BlobPart[]).arrayBuffer();
    expect([...(parsePcm16Wav(wav)?.samples ?? [])]).toEqual([10, -20, 30, 40, -50]);
    expect(dictationStatusOf(store, "A")).toBe("uploading");

    daemon.setConnected(true);
    await whenDictationStatus(store, "A", "empty");
    expect(canSave()).toBe(true);
    store.retry("A");
    await whenDictationStatus(store, "A", "idle");
    expect(drafts.get("draft:A")).toBe("after save");
    // The first attempt's late answer must not land a second transcript.
    answer.resolve({ dictationId: "stale", text: "stale" });
    await answer.promise;
    expect(drafts.get("draft:A")).toBe("after save");
  });
});
