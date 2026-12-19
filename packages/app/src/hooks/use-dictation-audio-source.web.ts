import { microphoneOwners, type MicrophoneClaim } from "@/audio/microphone-owners";
import { resampleToPcm16 } from "@/audio/pcm";
import {
  assertWebMicrophoneAvailable,
  connectPcm16Capture,
  requestWebMicrophone,
  stopMediaStream,
  type Pcm16Capture,
} from "@/audio/web-microphone";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parsePcm16Wav } from "@/utils/pcm16-wav";

import type {
  DictationAudioSource,
  DictationAudioSourceConfig,
} from "./use-dictation-audio-source.types";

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
  onError: ((err: Error) => void) | undefined;
}): Promise<void> {
  const { stoppedPromise, context, decodeAudioData, emitPcmSegments, onError } = input;
  try {
    const blob = await stoppedPromise;
    const arrayBuffer = await blob.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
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
      const floatPcm = decoded.getChannelData(0);
      emitPcmSegments(resampleToPcm16(floatPcm, decoded.sampleRate, 16000));
    }
  } catch (err) {
    onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

export function useDictationAudioSource(config: DictationAudioSourceConfig): DictationAudioSource {
  const [volume, setVolume] = useState(0);

  const onPcmSegmentRef = useRef(config.onPcmSegment);
  const onErrorRef = useRef(config.onError);

  useEffect(() => {
    onPcmSegmentRef.current = config.onPcmSegment;
    onErrorRef.current = config.onError;
  }, [config.onPcmSegment, config.onError]);

  const refs = useRef<{
    stream: MediaStream | null;
    context: AudioContext | null;
    capture: Pcm16Capture | null;
    claim: MicrophoneClaim | null;
    pending: Int16Array;
    started: boolean;
    mode: "pcm" | "recorder";
    recorder: RecorderRefs;
  }>({
    stream: null,
    context: null,
    capture: null,
    claim: null,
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
  });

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

  const start = useCallback(async () => {
    const AudioContextCtor = assertWebMicrophoneAvailable();
    // Dictation takes the microphone from a plugin recording before it opens its own stream.
    const claim = await microphoneOwners.claimForApp();
    let stream: MediaStream;
    try {
      stream = await requestWebMicrophone();
    } catch (error) {
      claim.release();
      throw error;
    }
    const context = new AudioContextCtor();

    try {
      const outputRate = 16000;
      const chunkSamples = outputRate; // ~1s

      refs.current.started = true;
      refs.current.mode = "pcm";

      const capture = connectPcm16Capture(context, stream, {
        onVolumeLevel: setVolume,
        onPcm(next) {
          if (!refs.current.started) {
            return;
          }
          refs.current.pending = concatInt16(refs.current.pending, next);
          while (refs.current.pending.length >= chunkSamples) {
            const chunk = refs.current.pending.slice(0, chunkSamples);
            refs.current.pending = refs.current.pending.slice(chunkSamples);
            onPcmSegmentRef.current(int16ToBase64(chunk));
          }
        },
      });

      refs.current = {
        ...refs.current,
        stream,
        context,
        capture,
        claim,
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
      claim.release();
      stopMediaStream(stream);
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
      claim.release();
      stopMediaStream(stream);
      throw err instanceof Error ? err : new Error(String(err));
    }

    refs.current = {
      ...refs.current,
      stream,
      context,
      capture: null,
      claim,
      pending: new Int16Array(0),
      started: true,
      mode: "recorder",
      recorder: recorderRefs,
    };
  }, []);

  const stop = useCallback(async () => {
    refs.current.started = false;
    setVolume(0);

    const { capture, claim, context, stream, pending, mode, recorder } = refs.current;

    capture?.disconnect();
    stopMediaStream(stream);
    claim?.release();

    if (mode === "recorder") {
      stopMediaRecorderIfActive(recorder.recorder);
      if (recorder.stoppedPromise) {
        await finalizeRecorderStoppedPromise({
          stoppedPromise: recorder.stoppedPromise,
          context,
          decodeAudioData,
          emitPcmSegments,
          onError: onErrorRef.current,
        });
      }
    }

    if (context) {
      try {
        await context.close();
      } catch {
        // no-op
      }
    }

    if (pending.length > 0) {
      onPcmSegmentRef.current(int16ToBase64(pending));
    }

    refs.current = {
      stream: null,
      context: null,
      capture: null,
      claim: null,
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
  }, [decodeAudioData, emitPcmSegments]);

  useEffect(() => {
    return () => {
      void stop().catch((err) => {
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
