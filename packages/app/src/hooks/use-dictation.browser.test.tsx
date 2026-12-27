import { act, cleanup, render } from "@testing-library/react";
import { createElement, Profiler } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AudioCaptureStartError } from "@/audio";
import { useDictation, type UseDictationResult } from "@/hooks/use-dictation";
import {
  createDictationStoreHarness,
  whenDictationStatus,
  type DictationStoreHarness,
} from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";

const HOME = { draftKey: "draft", open: null };
const PCM = new Uint8Array([1, 2, 3, 4]);

interface Received {
  text: string;
  autoSend: boolean;
}

afterEach(cleanup);

function mountDictation({ store }: DictationStoreHarness) {
  const latest: { dictation: UseDictationResult | null } = { dictation: null };
  const received: Received[] = [];
  const phases: string[] = [];
  const receive = (text: string, { autoSend }: { autoSend: boolean }) =>
    received.push({ text, autoSend });
  const onRender: React.ProfilerOnRenderCallback = (_id, phase) => phases.push(phase);

  function Probe({ targetKey }: { targetKey: string }) {
    const dictation = useDictation({
      targetKey,
      serverId: "host",
      home: HOME,
      muteAudioWhileDictating: false,
      onTranscript: receive,
      store,
    });
    latest.dictation = dictation;
    return null;
  }
  const tree = (targetKey: string | null) =>
    createElement(
      Profiler,
      { id: "dictation", onRender },
      targetKey === null ? null : <Probe targetKey={targetKey} />,
    );
  const view = render(tree("first"));
  return {
    received,
    phases,
    dictation: () => latest.dictation!,
    show: (targetKey: string | null) => view.rerender(tree(targetKey)),
  };
}

function transcribingHarness(text: string) {
  return createDictationStoreHarness(
    createFakeDictationDaemon({
      finishDictationStream: async (dictationId) => ({ dictationId, text }),
    }),
  );
}

describe("useDictation", () => {
  it("switches the target in one commit when already idle", () => {
    const { phases, show } = mountDictation(transcribingHarness("unused"));
    phases.length = 0;
    show("second");
    expect(phases).toEqual(["update"]);
  });

  it("shows the recording again after unmounting, and receives its transcript", async () => {
    const harness = transcribingHarness("came back");
    const { dictation, received, show } = mountDictation(harness);
    await act(() => dictation().startDictation());
    act(() => harness.microphone.emitPcm(PCM));
    show(null);
    expect(harness.microphone.stopCalls).toEqual([]);

    show("first");
    expect(dictation().status).toEqual({ kind: "recording" });
    await act(async () => {
      await dictation().confirmDictationAndSend();
      await whenDictationStatus(harness.store, "first", "idle");
    });
    // Nothing marked this composer as on screen, so it inserts for review.
    expect(received).toEqual([{ text: "came back", autoSend: false }]);
    expect(harness.drafts.size).toBe(0);
  });

  it("shows each target its own dictation", async () => {
    const harness = transcribingHarness("unused");
    const { dictation, show } = mountDictation(harness);
    await act(() => dictation().startDictation());
    show("second");
    expect(dictation().status).toEqual({ kind: "idle" });
    show("first");
    expect(dictation().status).toEqual({ kind: "recording" });
    await act(() => dictation().cancelDictation());
    expect(dictation().status).toEqual({ kind: "idle" });
  });

  it("says why dictation could not start, for the target that asked", async () => {
    const harness = transcribingHarness("unused");
    const { dictation, show } = mountDictation(harness);
    harness.microphone.setNextStart(async () => {
      throw new AudioCaptureStartError("noMicrophone", "No microphone");
    });
    await act(() => dictation().startDictation());
    expect(dictation().startError).toBe("noMicrophone");
    act(() => dictation().clearStartError());
    expect(dictation().startError).toBeNull();

    harness.microphone.setNextStart(async () => {
      throw new AudioCaptureStartError("noMicrophone", "No microphone");
    });
    await act(() => dictation().startDictation());
    show("second");
    expect(dictation().startError).toBeNull();
  });
});
