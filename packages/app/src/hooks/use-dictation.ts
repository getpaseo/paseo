import { useCallback } from "react";
import { useStore } from "zustand";
import type { AudioCaptureStartFailure } from "@/audio";
import {
  dictationStore,
  selectDictation,
  type DictationTarget,
  type DictationSnapshot,
  type DictationStore,
} from "@/dictation";
import { useKeyedState } from "@/hooks/use-keyed-state";

export interface UseDictationOptions {
  /** Null while the composer takes no dictation: it shows none, and its actions do nothing. */
  target: DictationTarget | null;
  serverId: string;
  muteAudioWhileDictating: boolean;
  inputDeviceId?: string | null;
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
  target,
  serverId,
  muteAudioWhileDictating,
  inputDeviceId,
  store = dictationStore,
}: UseDictationOptions): UseDictationResult {
  const targetKey = target?.key ?? null;
  const dictation = useStore(store, (state) => selectDictation(state, targetKey));
  const [startError, setStartError] = useKeyedState<AudioCaptureStartFailure | null, string | null>(
    targetKey,
    null,
  );

  const clearStartError = useCallback(() => setStartError(null), [setStartError]);
  const startDictation = useCallback(async () => {
    if (!target) return;
    setStartError(null);
    const failure = await store.start({
      target,
      serverId,
      muteOutput: muteAudioWhileDictating,
      inputDeviceId,
    });
    setStartError(failure);
  }, [inputDeviceId, muteAudioWhileDictating, serverId, setStartError, store, target]);
  const confirmDictation = useCallback(async () => {
    if (targetKey !== null) await store.confirm(targetKey, { autoSend: false });
  }, [store, targetKey]);
  const confirmDictationAndSend = useCallback(async () => {
    if (targetKey !== null) await store.confirm(targetKey, { autoSend: true });
  }, [store, targetKey]);
  const cancelDictation = useCallback(async () => {
    if (targetKey !== null) await store.cancel(targetKey);
  }, [store, targetKey]);
  const retryDictation = useCallback(() => {
    if (targetKey !== null) store.retry(targetKey);
  }, [store, targetKey]);
  const saveDictationRecording = useCallback(async () => {
    if (targetKey !== null) await store.saveRecording(targetKey);
  }, [store, targetKey]);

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
