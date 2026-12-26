import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  createDictationAudioSource,
  type DictationAudioSource,
  type DictationAudioSourceConfig,
  type DictationAudioSourceController,
  type DictationAudioSourceStopOptions,
} from "@/dictation";

export function useDictationAudioSource(config: DictationAudioSourceConfig): DictationAudioSource {
  const [volume, setVolume] = useState(0);
  const [isPaused, setIsPaused] = useState(false);

  const onPcmSegmentRef = useRef(config.onPcmSegment);
  const onErrorRef = useRef(config.onError);
  const onInterruptionRef = useRef(config.onInterruption);
  const onVolumeChangeRef = useRef(config.onVolumeChange);
  const onPausedChangeRef = useRef(config.onPausedChange);
  const isMountedRef = useRef(true);
  const controllerRef = useRef<DictationAudioSourceController | null>(null);

  useEffect(() => {
    onPcmSegmentRef.current = config.onPcmSegment;
    onErrorRef.current = config.onError;
    onInterruptionRef.current = config.onInterruption;
    onVolumeChangeRef.current = config.onVolumeChange;
    onPausedChangeRef.current = config.onPausedChange;
  }, [
    config.onPcmSegment,
    config.onError,
    config.onInterruption,
    config.onVolumeChange,
    config.onPausedChange,
  ]);

  const getOrCreateController = useCallback((): DictationAudioSourceController => {
    if (controllerRef.current) {
      return controllerRef.current;
    }
    controllerRef.current = createDictationAudioSource({
      onPcmSegment: (pcm16) => onPcmSegmentRef.current(pcm16),
      onError: (err) => onErrorRef.current?.(err),
      onInterruption: () => onInterruptionRef.current?.(),
      onVolumeChange: (next) => {
        if (isMountedRef.current) {
          setVolume(next);
        }
        onVolumeChangeRef.current?.(next);
      },
      onPausedChange: (next) => {
        if (isMountedRef.current) {
          setIsPaused(next);
        }
        onPausedChangeRef.current?.(next);
      },
    });
    return controllerRef.current;
  }, []);

  const start = useCallback(() => getOrCreateController().start(), [getOrCreateController]);

  const stop = useCallback(async (options?: DictationAudioSourceStopOptions) => {
    await controllerRef.current?.stop(options);
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const controller = controllerRef.current;
      controllerRef.current = null;
      void controller?.destroy().catch((err) => {
        onErrorRef.current?.(err instanceof Error ? err : new Error(String(err)));
      });
    };
  }, []);

  return useMemo(
    () => ({
      start,
      stop,
      volume,
      isPaused,
    }),
    [start, stop, volume, isPaused],
  );
}
