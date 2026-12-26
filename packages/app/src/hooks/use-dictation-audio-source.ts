import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  createDictationAudioSource,
  type DictationAudioSourceConfig,
  type DictationAudioSourceController,
  type DictationAudioSourceStopOptions,
} from "@/dictation";

export interface DictationAudioSource {
  start: () => Promise<void>;
  stop: (options?: DictationAudioSourceStopOptions) => Promise<void>;
  volume: number;
  isPaused: boolean;
}

export function useDictationAudioSource(config: DictationAudioSourceConfig): DictationAudioSource {
  const [volume, setVolume] = useState(0);
  const [isPaused, setIsPaused] = useState(false);

  const configRef = useRef(config);
  useLayoutEffect(() => {
    configRef.current = config;
  });

  const controllerRef = useRef<DictationAudioSourceController | null>(null);
  const getController = useCallback((): DictationAudioSourceController => {
    if (controllerRef.current) {
      return controllerRef.current;
    }
    const controller = createDictationAudioSource({
      onPcmSegment: (pcm16) => {
        configRef.current.onPcmSegment(pcm16);
      },
      onVolumeChange: (nextVolume) => {
        setVolume(nextVolume);
        configRef.current.onVolumeChange?.(nextVolume);
      },
      onPausedChange: (nextPaused) => {
        setIsPaused(nextPaused);
        configRef.current.onPausedChange?.(nextPaused);
      },
      onError: (error) => {
        configRef.current.onError?.(error);
      },
      onInterruption: () => {
        configRef.current.onInterruption?.();
      },
    });
    controllerRef.current = controller;
    return controller;
  }, []);

  useEffect(() => {
    return () => {
      const controller = controllerRef.current;
      controllerRef.current = null;
      void controller?.destroy().catch((err) => {
        configRef.current.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    };
  }, []);

  const start = useCallback(async () => {
    await getController().start();
  }, [getController]);

  const stop = useCallback(async (options?: DictationAudioSourceStopOptions) => {
    await controllerRef.current?.stop(options);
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
