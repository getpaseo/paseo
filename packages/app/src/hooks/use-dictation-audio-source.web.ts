import { AudioCaptureStartError } from "@/audio";
import { resampleToPcm16 } from "@/audio/pcm";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { isElectronRuntime } from "@/desktop/host";

import type {
  DictationAudioSource,
  DictationAudioSourceConfig,
  DictationAudioSourceStopOptions,
} from "./use-dictation-audio-source.types";

const getAudioContextCtor = (): typeof AudioContext | null => {
  if (typeof window === "undefined") {
    return null;
  }
  const ctor =
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).AudioContext ||
    (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return ctor ?? null;
};

const concatInt16 = (a: Int16Array, b: Int16Array): Int16Array => {
  if (a.length === 0) {
    return b;
  }
  if (b.length === 0) {
    return a;
  }
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

const int16ToFloat32 = (input: Int16Array): Float32Array => {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    out[i] = input[i] / 32768;
  }
  return out;
};

const int16ToBase64 = (pcm: Int16Array): string => {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

interface RecorderRefs {
  recorder: MediaRecorder | null;
  audioChunks: Blob[];
  stoppedPromise: Promise<Blob> | null;
  stoppedResolve: ((blob: Blob) => void) | null;
  stoppedReject: ((error: unknown) => void) | null;
}

interface AudioSourceRefs {
  generation: number;
  stream: MediaStream | null;
  context: AudioContext | null;
  source: MediaStreamAudioSourceNode | null;
  processor: ScriptProcessorNode | null;
  gain: GainNode | null;
  detachEndedListeners: (() => void) | null;
  pending: Int16Array;
  started: boolean;
  mode: "pcm" | "recorder";
  recorder: RecorderRefs;
}

function createEmptyAudioSourceRefs(): AudioSourceRefs {
  return {
    generation: 0,
    stream: null,
    context: null,
    source: null,
    processor: null,
    gain: null,
    detachEndedListeners: null,
    pending: new Int16Array(0),
    started: false,
    mode: "pcm",
    recorder: {
      recorder: null,
      audioChunks: [],
      stoppedPromise: null,
      stoppedResolve: null,
      stoppedReject: null,
    },
  };
}

function safeDisconnectNode(node: AudioNode | null): void {
  if (!node) return;
  try {
    node.disconnect();
  } catch {
    // no-op
  }
}

function disconnectDictationAudioGraph(graph: {
  processor: ScriptProcessorNode | null;
  source: AudioNode | null;
  gain: AudioNode | null;
  stream: MediaStream | null;
}): void {
  if (graph.processor) {
    try {
      graph.processor.onaudioprocess = null;
    } catch {
      // no-op
    }
    safeDisconnectNode(graph.processor);
  }
  safeDisconnectNode(graph.source);
  safeDisconnectNode(graph.gain);
  if (graph.stream) {
    graph.stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // no-op
      }
    });
  }
}

function stopMediaRecorderIfActive(recorder: MediaRecorder | null): void {
  if (!recorder) return;
  try {
    if (recorder.state === "recording") {
      recorder.stop();
    }
  } catch {
    // ignore stop errors; we still need to stop tracks
  }
}

async function finalizeRecorderStoppedPromise(input: {
  stoppedPromise: Promise<Blob>;
  context: AudioContext | null;
  decodeAudioData: (context: AudioContext, arrayBuffer: ArrayBuffer) => Promise<AudioBuffer>;
  emitPcmSegments: (pcm: Int16Array) => void;
  shouldFlush: () => boolean;
  onError: ((err: Error) => void) | undefined;
}): Promise<void> {
  const { stoppedPromise, context, decodeAudioData, emitPcmSegments, shouldFlush, onError } = input;
  try {
    const blob = await stoppedPromise;
    if (!shouldFlush()) {
      return;
    }
    const arrayBuffer = await blob.arrayBuffer();
    if (!shouldFlush() || arrayBuffer.byteLength === 0) {
      return;
    }
    const parsedWav = parsePcm16Wav(arrayBuffer);
    if (parsedWav) {
      const floatPcm = int16ToFloat32(parsedWav.samples);
      emitPcmSegments(resampleToPcm16(floatPcm, parsedWav.sampleRate, 16000));
      return;
    }
    if (context) {
      const decoded = await decodeAudioData(context, arrayBuffer);
      if (!shouldFlush()) {
        return;
      }
      const floatPcm = decoded.getChannelData(0);
      emitPcmSegments(resampleToPcm16(floatPcm, decoded.sampleRate, 16000));
    }
  } catch (err) {
    onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

async function requestMicrophone(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        noiseSuppression: true,
        echoCancellation: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === "NotAllowedError") {
        throw new AudioCaptureStartError("permissionDenied", error.message, { cause: error });
      }
      if (error.name === "NotFoundError") {
        throw new AudioCaptureStartError("noMicrophone", error.message, { cause: error });
      }
      if (error.name === "NotSupportedError") {
        throw new AudioCaptureStartError("unsupported", error.message, { cause: error });
      }
    }
    throw error;
  }
}

export function useDictationAudioSource(config: DictationAudioSourceConfig): DictationAudioSource {
  const [volume, setVolume] = useState(0);

  const onPcmSegmentRef = useRef(config.onPcmSegment);
  const onErrorRef = useRef(config.onError);
  const onInterruptionRef = useRef(config.onInterruption);

  useEffect(() => {
    onPcmSegmentRef.current = config.onPcmSegment;
    onErrorRef.current = config.onError;
    onInterruptionRef.current = config.onInterruption;
  }, [config.onPcmSegment, config.onError, config.onInterruption]);

  const activeGenerationRef = useRef(0);
  const refs = useRef<AudioSourceRefs>(createEmptyAudioSourceRefs());

  const decodeAudioData = useCallback(
    async (context: AudioContext, buffer: ArrayBuffer): Promise<AudioBuffer> => {
      const maybePromise = context.decodeAudioData(buffer);
      if (maybePromise && typeof maybePromise.then === "function") {
        return maybePromise;
      }
      return await new Promise<AudioBuffer>((resolve, reject) => {
        context.decodeAudioData(buffer, resolve, reject);
      });
    },
    [],
  );

  const emitPcmSegments = useCallback((pcm: Int16Array) => {
    const outputRate = 16000;
    const chunkSamples = outputRate; // ~1s
    let pending = pcm;
    while (pending.length >= chunkSamples) {
      const chunk = pending.slice(0, chunkSamples);
      pending = pending.slice(chunkSamples);
      onPcmSegmentRef.current(int16ToBase64(chunk));
    }
    if (pending.length > 0) {
      onPcmSegmentRef.current(int16ToBase64(pending));
    }
  }, []);

  const stop = useCallback(
    async (options?: DictationAudioSourceStopOptions) => {
      const discard = options?.discard ?? false;
      if (discard) {
        // Invalidate any pending finalize/close from an earlier non-discard stop()
        // even when refs.current has already been emptied.
        activeGenerationRef.current += 1;
      }
      // Snapshot and reset active refs synchronously before any await so a concurrent
      // start() owns fresh state and cannot be clobbered when this teardown completes.
      const snapshot = refs.current;
      refs.current = createEmptyAudioSourceRefs();
      setVolume(0);

      const {
        generation,
        processor,
        source,
        gain,
        context,
        stream,
        detachEndedListeners,
        pending,
        mode,
        recorder,
      } = snapshot;

      const shouldFlush = () =>
        !discard && generation > 0 && generation === activeGenerationRef.current;

      detachEndedListeners?.();
      disconnectDictationAudioGraph({ processor, source, gain, stream });

      if (mode === "recorder") {
        stopMediaRecorderIfActive(recorder.recorder);
        if (recorder.stoppedPromise) {
          if (!discard) {
            await finalizeRecorderStoppedPromise({
              stoppedPromise: recorder.stoppedPromise,
              context,
              decodeAudioData,
              emitPcmSegments,
              shouldFlush,
              onError: onErrorRef.current,
            });
          } else {
            void recorder.stoppedPromise.catch(() => undefined);
          }
        }
      }

      if (context) {
        try {
          await context.close();
        } catch {
          // no-op
        }
      }

      if (shouldFlush() && pending.length > 0) {
        onPcmSegmentRef.current(int16ToBase64(pending));
      }
    },
    [decodeAudioData, emitPcmSegments],
  );

  const watchStreamEnded = useCallback(
    (stream: MediaStream, generation: number): (() => void) => {
      const tracks = stream.getAudioTracks();
      let handled = false;
      const handleEnded = () => {
        if (handled || refs.current.generation !== generation || !refs.current.started) {
          return;
        }
        handled = true;
        void stop({ discard: true }).catch(() => undefined);
        onInterruptionRef.current?.();
      };
      for (const track of tracks) {
        track.addEventListener("ended", handleEnded);
      }
      return () => {
        handled = true;
        for (const track of tracks) {
          track.removeEventListener("ended", handleEnded);
        }
      };
    },
    [stop],
  );

  const start = useCallback(async () => {
    if (!window.isSecureContext && !isElectronRuntime()) {
      throw new AudioCaptureStartError(
        "insecureContext",
        `Microphone access requires HTTPS or localhost. Current origin: ${window.location.origin}`,
      );
    }

    const AudioContextCtor = getAudioContextCtor();
    if (!navigator.mediaDevices?.getUserMedia || !AudioContextCtor) {
      throw new AudioCaptureStartError("unsupported", "Browser audio capture is unavailable.");
    }

    const stream = await requestMicrophone();
    const context = new AudioContextCtor();
    const generation = (activeGenerationRef.current += 1);
    const detachEndedListeners = watchStreamEnded(stream, generation);

    try {
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const gain = context.createGain();
      gain.gain.value = 0;

      const outputRate = 16000;
      const chunkSamples = outputRate; // ~1s

      refs.current.generation = generation;
      refs.current.started = true;
      refs.current.mode = "pcm";

      processor.onaudioprocess = (event) => {
        if (!refs.current.started || refs.current.generation !== generation) {
          return;
        }
        const input = event.inputBuffer.getChannelData(0);

        let sumSquares = 0;
        for (let i = 0; i < input.length; i++) {
          const sample = input[i];
          sumSquares += sample * sample;
        }
        const rms = Math.sqrt(sumSquares / Math.max(1, input.length));
        const normalized = Math.min(1, Math.max(0, rms * 2));
        setVolume(normalized);

        const next = resampleToPcm16(input, context.sampleRate, outputRate);
        refs.current.pending = concatInt16(refs.current.pending, next);

        while (refs.current.pending.length >= chunkSamples) {
          const chunk = refs.current.pending.slice(0, chunkSamples);
          refs.current.pending = refs.current.pending.slice(chunkSamples);
          onPcmSegmentRef.current(int16ToBase64(chunk));
        }
      };

      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);

      refs.current = {
        ...refs.current,
        generation,
        stream,
        context,
        source,
        processor,
        gain,
        detachEndedListeners,
        pending: new Int16Array(0),
        started: true,
      };
      return;
    } catch {
      // Fall back to MediaRecorder for environments where MediaStreamAudioSourceNode
      // isn't available (e.g., Playwright tests with a stubbed getUserMedia).
    }

    const RecorderCtor =
      typeof window !== "undefined"
        ? (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder
        : undefined;
    if (!RecorderCtor) {
      detachEndedListeners();
      throw new Error("MediaRecorder unavailable");
    }

    const recorder = new RecorderCtor(stream, {
      mimeType: "audio/webm;codecs=opus",
    } as MediaRecorderOptions);

    const recorderRefs: RecorderRefs = {
      recorder,
      audioChunks: [],
      stoppedPromise: null,
      stoppedResolve: null,
      stoppedReject: null,
    };

    recorder.ondataavailable = (event: BlobEvent) => {
      const data: Blob | undefined = event?.data;
      if (data) {
        recorderRefs.audioChunks.push(data);
      }
    };
    recorder.addEventListener("error", (event: Event) => {
      recorderRefs.stoppedReject?.(event);
    });
    recorder.addEventListener("stop", () => {
      try {
        const blob =
          recorderRefs.audioChunks.length > 0
            ? new Blob(recorderRefs.audioChunks, { type: recorder.mimeType })
            : new Blob([], { type: recorder.mimeType });
        recorderRefs.stoppedResolve?.(blob);
      } catch (err) {
        recorderRefs.stoppedReject?.(err);
      }
    });

    recorderRefs.stoppedPromise = new Promise<Blob>((resolve, reject) => {
      recorderRefs.stoppedResolve = resolve;
      recorderRefs.stoppedReject = reject;
    });

    try {
      recorder.start();
    } catch (err) {
      detachEndedListeners();
      throw err instanceof Error ? err : new Error(String(err));
    }

    refs.current = {
      ...refs.current,
      generation,
      stream,
      context,
      source: null,
      processor: null,
      gain: null,
      detachEndedListeners,
      pending: new Int16Array(0),
      started: true,
      mode: "recorder",
      recorder: recorderRefs,
    };
  }, [watchStreamEnded]);

  useEffect(() => {
    return () => {
      void stop({ discard: true }).catch((err) => {
        onErrorRef.current?.(err instanceof Error ? err : new Error(String(err)));
      });
    };
  }, [stop]);

  return useMemo(
    () => ({
      start,
      stop,
      volume,
      isPaused: false,
    }),
    [start, stop, volume],
  );
}
