import { DictationStreamError } from "@getpaseo/client";
import { beforeEach, describe, expect, it } from "vitest";
import { AudioCaptureStartError } from "@/audio";
import { useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { createDeferred } from "@/test-utils/deferred";
import {
  asDaemonClient,
  createDictationStoreHarness,
  dictationStatusOf as statusOf,
  dictationTarget,
  openComposer,
  whenDictationStatus as whenStatus,
} from "@/test-utils/dictation-store-harness";
import {
  createFakeDictationDaemon,
  type FakeDictationDaemon,
} from "@/test-utils/fake-dictation-daemon";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { appendTranscriptToDraft, subscribeHostClient } from "./app-bindings";
import { selectDictation, selectOffScreenDictationKey, subscribeDictationStart } from "./store";

const PCM = new Uint8Array([1, 2, 3, 4]);

/** A host that transcribes to `text`, after rejecting the first `failures` attempts. */
function transcribingDaemon(text: string, failures = 0): FakeDictationDaemon {
  let remaining = failures;
  return createFakeDictationDaemon({
    finishDictationStream: async (dictationId) => {
      if (remaining > 0) {
        remaining -= 1;
        throw new DictationStreamError("Speech model missing", { retryable: false });
      }
      return { dictationId, text };
    },
  });
}

describe("the shared microphone", () => {
  it("announces each dictation once, before its microphone opens", async () => {
    const { store, microphone, input } = createDictationStoreHarness(transcribingDaemon("hi"));
    const log: string[] = [];
    const unsubscribe = subscribeDictationStart(store, () => log.push("start"));
    microphone.setNextStart(async () => {
      log.push("microphone opens");
    });

    await store.start(input("A"));
    microphone.emitPcm(PCM);
    microphone.setPaused(true);
    microphone.setPaused(false);
    await store.start(input("B"));
    await store.cancel("A");
    expect(log).toEqual(["start", "microphone opens"]);

    await store.start(input("B"));
    expect(log).toEqual(["start", "microphone opens", "start"]);

    await store.cancel("B");
    unsubscribe();
    await store.start(input("A"));
    expect(log).toHaveLength(3);
  });

  it("refuses a second dictation while another target records, and leaves that one recording", async () => {
    const { store, microphone, notices, input } = createDictationStoreHarness(
      transcribingDaemon("from A"),
    );
    const composerA = openComposer(store, dictationTarget("A"));
    await store.start(input("A"));
    microphone.emitPcm(PCM);

    expect(await store.start(input("B"))).toBeNull();

    expect(notices).toEqual([{ kind: "microphone_busy" }]);
    expect(store.getState().activeCaptureTargetKey).toBe("A");
    expect(statusOf(store, "A")).toBe("recording");
    expect(statusOf(store, "B")).toBe("idle");
    expect(microphone.stopCalls).toEqual([]);

    await store.confirm("A", { autoSend: false });
    await whenStatus(store, "A", "idle");
    expect(composerA.received).toEqual([{ text: "from A", autoSend: false }]);
  });

  it("is free again once a recording stops, is cancelled or is interrupted", async () => {
    const { store, microphone, input, record } = createDictationStoreHarness(
      createFakeDictationDaemon({ connected: false }),
    );
    await record("A", PCM);
    expect(store.getState().activeCaptureTargetKey).toBeNull();
    expect(statusOf(store, "A")).toBe("uploading");

    await store.start(input("B"));
    await store.cancel("B");
    expect(store.getState().activeCaptureTargetKey).toBeNull();

    await store.start(input("C"));
    microphone.emitPcm(PCM);
    microphone.triggerInterruption();
    expect(store.getState().activeCaptureTargetKey).toBeNull();
    expect(statusOf(store, "C")).toBe("failed");
    expect(statusOf(store, "A")).toBe("uploading");
  });

  it("stays held until a cancelled capture lets go, and never reopens it", async () => {
    const { store, microphone, input } = createDictationStoreHarness(createFakeDictationDaemon());
    const opening = createDeferred<void>();
    microphone.setNextStart(() => opening.promise);
    const started = store.start(input("A"));
    const cancelled = store.cancel("A");
    opening.resolve();
    await Promise.all([started, cancelled]);

    expect(store.getState().activeCaptureTargetKey).toBeNull();
    expect(store.getState().sessionsByTargetKey).toEqual({});
  });

  it("returns why it could not open, and lets the next dictation try again", async () => {
    const { store, microphone, input } = createDictationStoreHarness(createFakeDictationDaemon());
    microphone.setNextStart(async () => {
      throw new AudioCaptureStartError("permissionDenied", "Permission denied");
    });
    expect(await store.start(input("A"))).toBe("permissionDenied");
    expect(store.getState().sessionsByTargetKey).toEqual({});

    expect(await store.start(input("A"))).toBeNull();
    expect(statusOf(store, "A")).toBe("recording");
  });

  it("mutes other audio only once capture is live and restores it when capture ends", async () => {
    const { store, microphone, outputMute, input } = createDictationStoreHarness(
      createFakeDictationDaemon({ connected: false }),
    );
    // Cancel before any audio arrives never acquires a mute lease.
    await store.start(input("A", { muteOutput: true }));
    expect(outputMute.calls).toEqual([]);
    await store.cancel("A");
    expect(outputMute.calls).toEqual([]);

    await store.start(input("A", { muteOutput: true }));
    expect(outputMute.calls).toEqual([]);
    microphone.emitPcm(PCM);
    expect(outputMute.calls).toEqual(["acquire"]);
    await store.confirm("A", { autoSend: false });
    expect(outputMute.calls).toEqual(["acquire", "release"]);

    await store.start(input("B", { muteOutput: true }));
    microphone.emitPcm(PCM);
    expect(outputMute.calls).toEqual(["acquire", "release", "acquire"]);
    microphone.triggerInterruption();
    expect(outputMute.calls).toEqual(["acquire", "release", "acquire", "release"]);
  });

  it("keeps the screen awake while recording and releases it on confirm, cancel, and interruption", async () => {
    const { store, microphone, recordingWake, input } = createDictationStoreHarness(
      createFakeDictationDaemon({ connected: false }),
    );
    const composer = openComposer(store, dictationTarget("A"));

    // Failed capture open never acquires a wake lock.
    microphone.setNextStart(async () => {
      throw new AudioCaptureStartError("permissionDenied", "Permission denied");
    });
    expect(await store.start(input("A"))).toBe("permissionDenied");
    expect(recordingWake.active).toBe(0);

    // Active recording acquires a wake lock and keeps it even when the composer leaves the screen.
    await store.start(input("A"));
    expect(recordingWake.active).toBe(1);
    composer.close();
    expect(recordingWake.active).toBe(1);
    await store.confirm("A", { autoSend: false });
    expect(recordingWake.active).toBe(0);

    // Cancel releases the wake lock.
    await store.start(input("B"));
    expect(recordingWake.active).toBe(1);
    await store.cancel("B");
    expect(recordingWake.active).toBe(0);

    // Audio interruption releases the wake lock.
    await store.start(input("C"));
    expect(recordingWake.active).toBe(1);
    microphone.triggerInterruption();
    expect(recordingWake.active).toBe(0);
  });
});

describe("a dictation whose composer leaves", () => {
  it("keeps recording, and the composer that returns finds it where it was", async () => {
    const { store, microphone, input } = createDictationStoreHarness(
      transcribingDaemon("kept going"),
    );
    const first = openComposer(store, dictationTarget("A"));
    await store.start(input("A"));
    microphone.emitPcm(PCM);
    expect(selectOffScreenDictationKey(store.getState())).toBeNull();

    first.close();
    expect(selectOffScreenDictationKey(store.getState())).toBe("A");
    expect(microphone.stopCalls).toEqual([]);
    microphone.emitPcm(PCM);

    const returned = openComposer(store, dictationTarget("A"));
    expect(statusOf(store, "A")).toBe("recording");
    expect(selectOffScreenDictationKey(store.getState())).toBeNull();
    await store.confirm("A", { autoSend: true });
    await whenStatus(store, "A", "idle");

    expect(first.received).toEqual([]);
    expect(returned.received).toEqual([{ text: "kept going", autoSend: true }]);
  });

  it("keeps a failed recording for retry and save while another target dictates", async () => {
    const { store, savedFiles, notices, record } = createDictationStoreHarness(
      transcribingDaemon("hello", 1),
    );
    const composerA = openComposer(store, dictationTarget("A"));
    const speechA = new Uint8Array(new Int16Array([10, -20, 30]).buffer);
    await record("A", speechA);
    await whenStatus(store, "A", "failed");
    composerA.close();
    expect(notices).toEqual([{ kind: "failed", reason: "Speech model missing" }]);
    expect(selectOffScreenDictationKey(store.getState())).toBeNull();

    const composerB = openComposer(store, dictationTarget("B"));
    await record("B", PCM);
    await whenStatus(store, "B", "idle");
    expect(composerB.received).toEqual([{ text: "hello", autoSend: false }]);
    expect(statusOf(store, "A")).toBe("failed");
    composerB.close();

    const returnedA = openComposer(store, dictationTarget("A"));
    await store.saveRecording("A");
    const wav = await new Blob([...savedFiles[0].parts] as BlobPart[]).arrayBuffer();
    expect([...(parsePcm16Wav(wav)?.samples ?? [])]).toEqual([10, -20, 30]);
    store.retry("A");
    await whenStatus(store, "A", "idle");
    expect(returnedA.received).toEqual([{ text: "hello", autoSend: false }]);
    expect(store.getState().sessionsByTargetKey).toEqual({});
  });

  it("does not start over a recording that waits on a decision", async () => {
    const { store, input, record } = createDictationStoreHarness(transcribingDaemon("hello", 1));
    await record("A", PCM);
    await whenStatus(store, "A", "failed");
    await store.start(input("A"));
    expect(statusOf(store, "A")).toBe("failed");
    expect(store.getState().activeCaptureTargetKey).toBeNull();
  });

  it("only inserts after a retry, because the send belonged to the failed attempt", async () => {
    const { store, record } = createDictationStoreHarness(transcribingDaemon("hello", 1));
    const composer = openComposer(store, dictationTarget("A"));
    await record("A", PCM, true);
    await whenStatus(store, "A", "failed");
    store.retry("A");
    await whenStatus(store, "A", "idle");
    expect(composer.received).toEqual([{ text: "hello", autoSend: false }]);
  });

  it("inserts without sending when its composer is mounted but hidden", async () => {
    const { store, drafts, notices, record } = createDictationStoreHarness(
      transcribingDaemon("hidden tab"),
    );
    const composer = openComposer(store, dictationTarget("A"));
    composer.hide();
    await record("A", PCM, true);
    await whenStatus(store, "A", "idle");
    expect(composer.received).toEqual([{ text: "hidden tab", autoSend: false }]);
    expect(notices).toEqual([{ kind: "saved_to_draft" }]);
    expect(drafts.size).toBe(0);
  });

  it.each([
    ["first", [true, false]],
    ["last", [false, true]],
  ])("sends through the composer on screen when it attached %s", async (_label, attached) => {
    const { store, record } = createDictationStoreHarness(transcribingDaemon("hello"));
    const composers = attached.map((isOnScreen) => {
      const composer = openComposer(store, dictationTarget("A"));
      if (!isOnScreen) composer.hide();
      return { isOnScreen, composer };
    });
    await record("A", PCM, true);
    await whenStatus(store, "A", "idle");
    for (const { isOnScreen, composer } of composers) {
      expect(composer.received).toEqual(isOnScreen ? [{ text: "hello", autoSend: true }] : []);
    }
  });

  it("inserts without sending when sending would now go somewhere else", async () => {
    const daemon = transcribingDaemon("meant for the first host");
    daemon.setConnected(false);
    const { store, notices, record } = createDictationStoreHarness(daemon);
    const onFirstHost = openComposer(store, dictationTarget("A", { sendsTo: "first host" }));
    await record("A", PCM, true);
    onFirstHost.close();
    const onSecondHost = openComposer(store, dictationTarget("A", { sendsTo: "second host" }));
    daemon.setConnected(true);
    await whenStatus(store, "A", "idle");
    expect(onSecondHost.received).toEqual([{ text: "meant for the first host", autoSend: false }]);
    expect(notices).toEqual([{ kind: "saved_to_draft" }]);
  });

  it("sends to the destination on screen when the user chose to send", async () => {
    const { store, microphone, input } = createDictationStoreHarness(transcribingDaemon("hello"));
    const firstTarget = dictationTarget("A", { sendsTo: "first host" });
    const onFirstHost = openComposer(store, firstTarget);
    await store.start(input("A", { target: firstTarget }));
    microphone.emitPcm(PCM);
    onFirstHost.close();
    const onSecondHost = openComposer(store, dictationTarget("A", { sendsTo: "second host" }));
    await store.confirm("A", { autoSend: true });
    await whenStatus(store, "A", "idle");
    expect(onSecondHost.received).toEqual([{ text: "hello", autoSend: true }]);
  });

  it("discards the recording and its transcription on cancel", async () => {
    const daemon = createFakeDictationDaemon({ connected: false });
    const { store, drafts, record } = createDictationStoreHarness(daemon);
    await record("A", PCM);
    await store.cancel("A");
    expect(store.getState().sessionsByTargetKey).toEqual({});
    daemon.setConnected(true);
    expect(daemon.started).toEqual([]);
    expect(drafts.size).toBe(0);
  });
});

describe("the dictation shown off screen", () => {
  it("prefers the one being recorded, then the newest still transcribing", async () => {
    const { store, input, record } = createDictationStoreHarness(
      createFakeDictationDaemon({ connected: false }),
    );
    await record("A", PCM);
    await record("B", PCM);
    expect([statusOf(store, "A"), statusOf(store, "B")]).toEqual(["uploading", "uploading"]);
    await store.start(input("C"));
    expect(selectOffScreenDictationKey(store.getState())).toBe("C");
    await store.cancel("C");
    expect(selectOffScreenDictationKey(store.getState())).toBe("B");
    await store.cancel("B");
    expect(selectOffScreenDictationKey(store.getState())).toBe("A");
  });

  it("prefers the recording over transcriptions that started after it", async () => {
    const { store, input, record } = createDictationStoreHarness(transcribingDaemon("hello", 1));
    await record("A", PCM);
    await whenStatus(store, "A", "failed");
    await store.start(input("B"));
    store.retry("A");
    expect(selectOffScreenDictationKey(store.getState())).toBe("B");
  });

  it("leads back to the composer that showed it last", async () => {
    const { store, input } = createDictationStoreHarness(createFakeDictationDaemon());
    const opened: string[] = [];
    const first = dictationTarget("A", { open: () => opened.push("first") });
    const second = dictationTarget("A", { open: () => opened.push("second") });
    const composer = openComposer(store, first);
    await store.start(input("A", { target: first }));
    composer.close();
    openComposer(store, second).close();
    store.getState().sessionsByTargetKey.A.target.open?.();
    expect(opened).toEqual(["second"]);
  });
});

describe("a dictation in the app", () => {
  const DRAFT_KEY = "agent:host:A";

  beforeEach(() => {
    useDraftStore.setState({ drafts: {}, textReplacementRequestByDraftKey: {} });
    useSessionStore.getState().clearSession("host");
  });

  function createAppHarness(daemon: FakeDictationDaemon) {
    useSessionStore.getState().initializeSession("host", asDaemonClient(daemon));
    const harness = createDictationStoreHarness(daemon, {
      subscribeHostClient,
      appendToDraft: appendTranscriptToDraft,
    });
    return {
      ...harness,
      start: () => harness.store.start(harness.input(DRAFT_KEY)),
    };
  }

  const draftText = () => useDraftStore.getState().getDraftInput(DRAFT_KEY)?.text;

  it.each([
    ["an empty draft", null, "spoken words"],
    ["after existing text with one space", "typed words", "typed words spoken words"],
    ["after text that already ends in whitespace", "typed\n", "typed\nspoken words"],
  ])("lands in %s when its composer is gone", async (_label, existing, expected) => {
    const { store, microphone, notices, start } = createAppHarness(
      transcribingDaemon("spoken words"),
    );
    if (existing !== null) {
      useDraftStore.getState().editDraftText({ draftKey: DRAFT_KEY, text: existing });
    }
    const composer = openComposer(store, dictationTarget(DRAFT_KEY));
    await start();
    microphone.emitPcm(PCM);
    composer.close();
    await store.confirm(DRAFT_KEY, { autoSend: false });
    await whenStatus(store, DRAFT_KEY, "idle");

    expect(draftText()).toBe(expected);
    expect(composer.received).toEqual([]);
    expect(notices).toEqual([]);
    expect(store.getState().sessionsByTargetKey).toEqual({});
  });

  it("does not bring back the text of a draft that was already sent", async () => {
    const { store, microphone, start } = createAppHarness(transcribingDaemon("spoken words"));
    useDraftStore.getState().editDraftText({ draftKey: DRAFT_KEY, text: "sent words" });
    useDraftStore.getState().clearDraftInput({ draftKey: DRAFT_KEY, lifecycle: "sent" });
    await start();
    microphone.emitPcm(PCM);
    await store.confirm(DRAFT_KEY, { autoSend: false });
    await whenStatus(store, DRAFT_KEY, "idle");
    expect(draftText()).toBe("spoken words");
  });

  it("saves to the draft and says so when a transcript meant to be sent finds no composer", async () => {
    const { store, microphone, notices, start } = createAppHarness(
      transcribingDaemon("spoken words"),
    );
    const composer = openComposer(store, dictationTarget(DRAFT_KEY));
    await start();
    microphone.emitPcm(PCM);
    const confirmed = store.confirm(DRAFT_KEY, { autoSend: true });
    composer.close();
    await confirmed;
    await whenStatus(store, DRAFT_KEY, "idle");
    expect(draftText()).toBe("spoken words");
    expect(notices).toEqual([{ kind: "saved_to_draft" }]);
  });

  it("finishes on the host's new client when it reconnects without the composer", async () => {
    const offline = createFakeDictationDaemon({ connected: false });
    const reconnected = transcribingDaemon("after reconnect");
    const { store, microphone, start } = createAppHarness(offline);
    const composer = openComposer(store, dictationTarget(DRAFT_KEY));
    await start();
    microphone.emitPcm(PCM);
    composer.close();
    await store.confirm(DRAFT_KEY, { autoSend: false });
    expect(statusOf(store, DRAFT_KEY)).toBe("uploading");
    expect(selectDictation(store.getState(), DRAFT_KEY).canSaveRecording).toBe(true);

    useSessionStore.getState().updateSessionClient("host", asDaemonClient(reconnected));
    await whenStatus(store, DRAFT_KEY, "idle");
    expect(offline.started).toEqual([]);
    expect(reconnected.chunks).toHaveLength(1);
    expect(draftText()).toBe("after reconnect");
  });

  it("resumes streaming on the same client when it reconnects during a recording", async () => {
    const daemon = createFakeDictationDaemon({ connected: false });
    const { store, microphone, start } = createAppHarness(daemon);
    await start();
    microphone.emitPcm(PCM);
    daemon.setConnected(true);
    await daemon.waitFor(() => daemon.chunks.length === 1);
    expect(statusOf(store, DRAFT_KEY)).toBe("recording");
  });
});
