import { useCallback, useLayoutEffect } from "react";
import { useStore } from "zustand";
import type { AudioCaptureStartFailure } from "@/audio";
import {
  dictationStore,
  selectDictation,
  type DictationHome,
  type DictationSnapshot,
  type DictationStore,
} from "@/dictation";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { useStableEvent } from "@/hooks/use-stable-event";

export interface UseDictationOptions {
  /** What is being dictated to. */
  targetKey: string;
  serverId: string;
  home: DictationHome;
  muteAudioWhileDictating: boolean;
  onTranscript: (text: string, options: { autoSend: boolean }) => void;
  store?: DictationStore;
}

export interface UseDictationResult extends DictationSnapshot {
  startError: AudioCaptureStartFailure | null;
  clearStartError: () => void;
  startDictation: () => Promise<void>;
  confirmDictation: () => Promise<void>;
  confirmDictationAndSend: () => Promise<void>;
  /** Drops the recording, whether it is running, being transcribed or kept for a retry. */
  cancelDictation: () => Promise<void>;
  retryDictation: () => void;
  saveDictationRecording: () => Promise<void>;
}

/** A composer's view of its target's dictation. The dictation itself outlives the composer. */
export function useDictation({
  targetKey,
  serverId,
  home,
  muteAudioWhileDictating,
  onTranscript,
  store = dictationStore,
}: UseDictationOptions): UseDictationResult {
  const dictation = useStore(store, (state) => selectDictation(state, targetKey));
  const [startError, setStartError] = useKeyedState<AudioCaptureStartFailure | null>(
    targetKey,
    null,
  );

  const receiveTranscript = useStableEvent(onTranscript);
  useLayoutEffect(
    () => store.attachComposer(targetKey, { receiveTranscript }),
    [receiveTranscript, store, targetKey],
  );

  const clearStartError = useCallback(() => setStartError(null), [setStartError]);
  const startDictation = useCallback(async () => {
    setStartError(null);
    const failure = await store.start({
      targetKey,
      serverId,
      home,
      muteOutput: muteAudioWhileDictating,
    });
    setStartError(failure);
  }, [home, muteAudioWhileDictating, serverId, setStartError, store, targetKey]);
  const confirmDictation = useCallback(
    () => store.confirm(targetKey, { autoSend: false }),
    [store, targetKey],
  );
  const confirmDictationAndSend = useCallback(
    () => store.confirm(targetKey, { autoSend: true }),
    [store, targetKey],
  );
  const cancelDictation = useCallback(() => store.cancel(targetKey), [store, targetKey]);
  const retryDictation = useCallback(() => store.retry(targetKey), [store, targetKey]);
  const saveDictationRecording = useCallback(
    () => store.saveRecording(targetKey),
    [store, targetKey],
  );

  return {
    ...dictation,
    startError,
    clearStartError,
    startDictation,
    confirmDictation,
    confirmDictationAndSend,
    cancelDictation,
    retryDictation,
    saveDictationRecording,
  };
}
