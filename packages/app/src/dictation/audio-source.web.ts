import { AudioCaptureStartError } from "@/audio";
import { resampleToPcm16 } from "@/audio/pcm";
import { isElectronRuntime } from "@/desktop/host";
import { parsePcm16Wav } from "@/utils/pcm16-wav";

import { createAudioSourceLifecycle } from "./audio-source-lifecycle";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";

const OUTPUT_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = OUTPUT_SAMPLE_RATE; // ~1s

const getAudioContextCtor = (): typeof AudioContext | null => {
  if (typeof window === "undefined") {
    return null;
  }
  const browserWindow = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  return browserWindow.AudioContext || browserWindow.webkitAudioContext || null;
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

const int16ToPcmBytes = (pcm: Int16Array): Uint8Array =>
  new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);

interface RecorderState {
  recorder: MediaRecorder | null;
  audioChunks: Blob[];
  stoppedPromise: Promise<Blob> | null;
  stoppedResolve: ((blob: Blob) => void) | null;
  stoppedReject: ((error: unknown) => void) | null;
}

interface AudioSourceState {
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
  recorder: RecorderState;
}

function createEmptyAudioSourceState(): AudioSourceState {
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

async function decodeAudioData(context: AudioContext, buffer: ArrayBuffer): Promise<AudioBuffer> {
  const maybePromise = context.decodeAudioData(buffer);
  if (maybePromise && typeof maybePromise.then === "function") {
    return maybePromise;
  }
  return await new Promise<AudioBuffer>((resolve, reject) => {
    context.decodeAudioData(buffer, resolve, reject);
  });
}

async function finalizeRecorderStoppedPromise(input: {
  stoppedPromise: Promise<Blob>;
  context: AudioContext | null;
  emitPcmSegments: (pcm: Int16Array) => void;
  shouldFlush: () => boolean;
  onError: ((err: Error) => void) | undefined;
}): Promise<void> {
  const { stoppedPromise, context, emitPcmSegments, shouldFlush, onError } = input;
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
      emitPcmSegments(resampleToPcm16(floatPcm, parsedWav.sampleRate, OUTPUT_SAMPLE_RATE));
      return;
    }
    if (context) {
      const decoded = await decodeAudioData(context, arrayBuffer);
      if (!shouldFlush()) {
        return;
      }
      const floatPcm = decoded.getChannelData(0);
      emitPcmSegments(resampleToPcm16(floatPcm, decoded.sampleRate, OUTPUT_SAMPLE_RATE));
    }
  } catch (err) {
    if (!shouldFlush()) {
      return;
    }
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

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  const lifecycle = createAudioSourceLifecycle(config);
  let state = createEmptyAudioSourceState();

  const emitPcmSegments = (pcm: Int16Array) => {
    let pending = pcm;
    while (pending.length >= CHUNK_SAMPLES) {
      const chunk = pending.slice(0, CHUNK_SAMPLES);
      pending = pending.slice(CHUNK_SAMPLES);
      config.onPcmSegment(int16ToPcmBytes(chunk));
    }
    if (pending.length > 0) {
      config.onPcmSegment(int16ToPcmBytes(pending));
    }
  };

  const stop = async (options?: DictationAudioSourceStopOptions): Promise<void> => {
    const discard = options?.discard ?? false;
    if (discard) {
      // Invalidate any pending permission request, finalize, or close from an earlier
      // start() or non-discard stop(), even when active state has already been emptied.
      lifecycle.invalidate();
    }
    // Snapshot and reset active state synchronously before any await so a concurrent
    // start() owns fresh state and cannot be clobbered when this teardown completes.
    const snapshot = state;
    state = createEmptyAudioSourceState();
    lifecycle.setVolume(0);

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

    const shouldFlush = () => !discard && lifecycle.isCurrent(generation);

    detachEndedListeners?.();
    disconnectDictationAudioGraph({ processor, source, gain, stream });

    if (mode === "recorder") {
      stopMediaRecorderIfActive(recorder.recorder);
      if (recorder.stoppedPromise) {
        if (!discard) {
          await finalizeRecorderStoppedPromise({
            stoppedPromise: recorder.stoppedPromise,
            context,
            emitPcmSegments,
            shouldFlush,
            onError: config.onError,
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
      config.onPcmSegment(int16ToPcmBytes(pending));
    }
  };

  const watchStreamEnded = (stream: MediaStream, generation: number): (() => void) => {
    const tracks = stream.getAudioTracks();
    let handled = false;
    const handleEnded = () => {
      if (
        handled ||
        !lifecycle.isCurrent(generation) ||
        state.generation !== generation ||
        !state.started
      ) {
        return;
      }
      handled = true;
      void stop({ discard: true }).catch(() => undefined);
      config.onInterruption?.();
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
  };

  const start = async (): Promise<void> => {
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

    const generation = lifecycle.begin();
    const stream = await requestMicrophone();
    if (!lifecycle.isCurrent(generation)) {
      disconnectDictationAudioGraph({ processor: null, source: null, gain: null, stream });
      return;
    }

    let context: AudioContext | null = null;
    let detachEndedListeners: (() => void) | null = null;
    let committed = false;

    try {
      const audioContext = new AudioContextCtor();
      context = audioContext;
      detachEndedListeners = watchStreamEnded(stream, generation);

      try {
        const source = audioContext.createMediaStreamSource(stream);
        const processor = audioContext.createScriptProcessor(4096, 1, 1);
        const gain = audioContext.createGain();
        gain.gain.value = 0;

        state.generation = generation;
        state.started = true;
        state.mode = "pcm";

        processor.onaudioprocess = (event) => {
          if (
            !state.started ||
            !lifecycle.isCurrent(generation) ||
            state.generation !== generation
          ) {
            return;
          }
          const input = event.inputBuffer.getChannelData(0);

          let sumSquares = 0;
          for (let i = 0; i < input.length; i += 1) {
            const sample = input[i];
            sumSquares += sample * sample;
          }
          const rms = Math.sqrt(sumSquares / Math.max(1, input.length));
          const normalized = Math.min(1, Math.max(0, rms * 2));
          lifecycle.setVolume(normalized);

          const next = resampleToPcm16(input, audioContext.sampleRate, OUTPUT_SAMPLE_RATE);
          state.pending = concatInt16(state.pending, next);

          while (state.pending.length >= CHUNK_SAMPLES) {
            const chunk = state.pending.slice(0, CHUNK_SAMPLES);
            state.pending = state.pending.slice(CHUNK_SAMPLES);
            config.onPcmSegment(int16ToPcmBytes(chunk));
          }
        };

        source.connect(processor);
        processor.connect(gain);
        gain.connect(audioContext.destination);

        state = {
          ...state,
          generation,
          stream,
          context: audioContext,
          source,
          processor,
          gain,
          detachEndedListeners,
          pending: new Int16Array(0),
          started: true,
        };
        committed = true;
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
        throw new Error("MediaRecorder unavailable");
      }

      const recorder = new RecorderCtor(stream, {
        mimeType: "audio/webm;codecs=opus",
      } as MediaRecorderOptions);

      const recorderState: RecorderState = {
        recorder,
        audioChunks: [],
        stoppedPromise: null,
        stoppedResolve: null,
        stoppedReject: null,
      };

      recorder.ondataavailable = (event: BlobEvent) => {
        const data: Blob | undefined = event?.data;
        if (data) {
          recorderState.audioChunks.push(data);
        }
      };
      recorder.addEventListener("error", (event: Event) => {
        recorderState.stoppedReject?.(event);
      });
      recorder.addEventListener("stop", () => {
        try {
          const blob =
            recorderState.audioChunks.length > 0
              ? new Blob(recorderState.audioChunks, { type: recorder.mimeType })
              : new Blob([], { type: recorder.mimeType });
          recorderState.stoppedResolve?.(blob);
        } catch (err) {
          recorderState.stoppedReject?.(err);
        }
      });

      recorderState.stoppedPromise = new Promise<Blob>((resolve, reject) => {
        recorderState.stoppedResolve = resolve;
        recorderState.stoppedReject = reject;
      });

      recorder.start();

      state = {
        ...state,
        generation,
        stream,
        context: audioContext,
        source: null,
        processor: null,
        gain: null,
        detachEndedListeners,
        pending: new Int16Array(0),
        started: true,
        mode: "recorder",
        recorder: recorderState,
      };
      committed = true;
    } catch (err) {
      if (!committed) {
        detachEndedListeners?.();
        disconnectDictationAudioGraph({ processor: null, source: null, gain: null, stream });
        await context?.close().catch(() => undefined);
      }
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  return {
    start,
    stop,
    destroy: () => stop({ discard: true }),
    getVolume: lifecycle.getVolume,
    isPaused: lifecycle.isPaused,
  };
}
