import { act, cleanup, render } from "@testing-library/react";
import { createElement, Profiler } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { AudioCaptureStartError } from "@/audio";
import { useDictation, type UseDictationResult } from "@/hooks/use-dictation";
import {
  createDictationStoreHarness,
  dictationTarget,
  whenDictationStatus,
  type DictationStoreHarness,
} from "@/test-utils/dictation-store-harness";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";

const TARGETS = { first: dictationTarget("first"), second: dictationTarget("second") };
type TargetKey = keyof typeof TARGETS;
const PCM = new Uint8Array([1, 2, 3, 4]);

afterEach(cleanup);

function mountDictation({ store }: DictationStoreHarness) {
  const latest: { dictation: UseDictationResult | null } = { dictation: null };
  const phases: string[] = [];
  const onRender: React.ProfilerOnRenderCallback = (_id, phase) => phases.push(phase);

  function Probe({ targetKey }: { targetKey: TargetKey }) {
    const dictation = useDictation({
      target: TARGETS[targetKey],
      serverId: "host",
      muteAudioWhileDictating: false,
      store,
    });
    latest.dictation = dictation;
    return null;
  }
  const tree = (targetKey: TargetKey | null) =>
    createElement(
      Profiler,
      { id: "dictation", onRender },
      targetKey === null ? null : <Probe targetKey={targetKey} />,
    );
  const view = render(tree("first"));
  return {
    phases,
    dictation: () => latest.dictation!,
    show: (targetKey: TargetKey | null) => view.rerender(tree(targetKey)),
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

  it("shows the recording again after unmounting, and can finish it", async () => {
    const harness = transcribingHarness("came back");
    const { dictation, show } = mountDictation(harness);
    await act(() => dictation().startDictation());
    act(() => harness.microphone.emitPcm(PCM));
    show(null);
    expect(harness.microphone.stopCalls).toEqual([]);

    show("first");
    expect(dictation().status).toEqual({ kind: "recording" });
    await act(async () => {
      await dictation().confirmDictation();
      await whenDictationStatus(harness.store, "first", "idle");
    });
    expect(harness.drafts.get("draft:first")).toBe("came back");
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
