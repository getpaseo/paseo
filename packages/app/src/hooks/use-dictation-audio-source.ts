import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  createDictationAudioSource,
  type DictationAudioSourceCallbacks,
  type DictationAudioSourceController,
} from "@/dictation";

import type {
  DictationAudioSource,
  DictationAudioSourceConfig,
} from "./use-dictation-audio-source.types";

export interface UseDictationAudioSourceOptions extends DictationAudioSourceConfig {
  createSource?: (callbacks: DictationAudioSourceCallbacks) => DictationAudioSourceController;
}

export function useDictationAudioSource(
  config: UseDictationAudioSourceOptions,
): DictationAudioSource {
  const [volume, setVolume] = useState(0);
  const [isPaused, setIsPaused] = useState(false);

  const onPcmSegmentRef = useRef(config.onPcmSegment);
  const onErrorRef = useRef(config.onError);
  const onInterruptionRef = useRef(config.onInterruption);
  const createSourceRef = useRef(config.createSource ?? createDictationAudioSource);

  useEffect(() => {
    onPcmSegmentRef.current = config.onPcmSegment;
    onErrorRef.current = config.onError;
    onInterruptionRef.current = config.onInterruption;
    createSourceRef.current = config.createSource ?? createDictationAudioSource;
  }, [config.onPcmSegment, config.onError, config.onInterruption, config.createSource]);

  const controllerRef = useRef<DictationAudioSourceController | null>(null);

  const getOrCreateController = useCallback((): DictationAudioSourceController => {
    if (!controllerRef.current) {
      controllerRef.current = createSourceRef.current({
        onPcmSegment: (pcm16) => {
          onPcmSegmentRef.current(pcm16);
        },
        onVolumeChange: (level) => {
          setVolume(level);
        },
        onPausedChange: (paused) => {
          setIsPaused(paused);
        },
        onError: (error) => {
          onErrorRef.current?.(error);
        },
        onInterruption: () => {
          onInterruptionRef.current?.();
        },
      });
    }
    return controllerRef.current;
  }, []);

  const start = useCallback(async () => {
    await getOrCreateController().start();
  }, [getOrCreateController]);

  const stop = useCallback(async () => {
    await controllerRef.current?.stop();
    setVolume(0);
    setIsPaused(false);
  }, []);

  useEffect(() => {
    return () => {
      const controller = controllerRef.current;
      controllerRef.current = null;
      void controller?.dispose().catch((err) => {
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

export type {
  DictationAudioSource,
  DictationAudioSourceConfig,
} from "./use-dictation-audio-source.types";
