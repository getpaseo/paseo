import { AudioCaptureStartError } from "@/audio";
import { resampleToPcm16 } from "@/audio/pcm";
import { isElectronRuntime } from "@/desktop/host";
import { parsePcm16Wav } from "@/utils/pcm16-wav";

import type {
  DictationAudioSourceCallbacks,
  DictationAudioSourceController,
} from "./audio-source.types";

const OUTPUT_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = OUTPUT_SAMPLE_RATE; // ~1s

export interface WebDictationAudioSourceDeps {
  isElectronRuntime?: () => boolean;
}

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

const int16ToUint8 = (pcm: Int16Array): Uint8Array =>
  new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);

interface RecorderState {
  recorder: MediaRecorder | null;
  audioChunks: Blob[];
  stoppedPromise: Promise<Blob> | null;
  stoppedResolve: ((blob: Blob) => void) | null;
  stoppedReject: ((error: unknown) => void) | null;
}

interface CaptureState {
  stream: MediaStream | null;
  context: AudioContext | null;
  source: MediaStreamAudioSourceNode | null;
  processor: ScriptProcessorNode | null;
  gain: GainNode | null;
  pending: Int16Array;
  started: boolean;
  mode: "pcm" | "recorder";
  recorder: RecorderState;
}

function createEmptyRecorderState(): RecorderState {
  return {
    recorder: null,
    audioChunks: [],
    stoppedPromise: null,
    stoppedResolve: null,
    stoppedReject: null,
  };
}

function createEmptyCaptureState(): CaptureState {
  return {
    stream: null,
    context: null,
    source: null,
    processor: null,
    gain: null,
    pending: new Int16Array(0),
    started: false,
    mode: "pcm",
    recorder: createEmptyRecorderState(),
  };
}

function safeDisconnectNode(node: AudioNode | null): void {
  if (!node) {
    return;
  }
  try {
    node.disconnect();
  } catch {
    // no-op
  }
}

function stopMediaTracks(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // no-op
    }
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
  stopMediaTracks(graph.stream);
}

function stopMediaRecorderIfActive(recorder: MediaRecorder | null): void {
  if (!recorder) {
    return;
  }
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
  onError: ((err: Error) => void) | undefined;
}): Promise<void> {
  const { stoppedPromise, context, emitPcmSegments, onError } = input;
  try {
    const blob = await stoppedPromise;
    const arrayBuffer = await blob.arrayBuffer();
    if (arrayBuffer.byteLength === 0) {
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
      const floatPcm = decoded.getChannelData(0);
      emitPcmSegments(resampleToPcm16(floatPcm, decoded.sampleRate, OUTPUT_SAMPLE_RATE));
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

export function createDictationAudioSource(
  callbacks: DictationAudioSourceCallbacks,
  deps: WebDictationAudioSourceDeps = {},
): DictationAudioSourceController {
  const checkIsElectron = deps.isElectronRuntime ?? isElectronRuntime;
  let state = createEmptyCaptureState();
  let disposed = false;

  const emitChunk = (pcm: Int16Array): void => {
    if (disposed || pcm.length === 0) {
      return;
    }
    callbacks.onPcmSegment(int16ToUint8(pcm));
  };

  const emitPcmSegments = (pcm: Int16Array): void => {
    let pending = pcm;
    while (pending.length >= CHUNK_SAMPLES) {
      const chunk = pending.slice(0, CHUNK_SAMPLES);
      pending = pending.slice(CHUNK_SAMPLES);
      emitChunk(chunk);
    }
    if (pending.length > 0) {
      emitChunk(pending);
    }
  };

  const stop = async (): Promise<void> => {
    const wasStarted = state.started;
    const { processor, source, gain, context, stream, pending, mode, recorder } = state;
    state = createEmptyCaptureState();

    if (wasStarted && !disposed) {
      callbacks.onVolumeChange?.(0);
    }

    disconnectDictationAudioGraph({ processor, source, gain, stream });

    if (mode === "recorder") {
      stopMediaRecorderIfActive(recorder.recorder);
      if (recorder.stoppedPromise) {
        await finalizeRecorderStoppedPromise({
          stoppedPromise: recorder.stoppedPromise,
          context,
          emitPcmSegments,
          onError: disposed ? undefined : callbacks.onError,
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
      emitChunk(pending);
    }
  };

  const start = async (): Promise<void> => {
    if (disposed) {
      throw new Error("Dictation audio source has been disposed");
    }
    if (!window.isSecureContext && !checkIsElectron()) {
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
    if (disposed) {
      stopMediaTracks(stream);
      throw new Error("Dictation audio source has been disposed");
    }

    const context = new AudioContextCtor();

    try {
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const gain = context.createGain();
      gain.gain.value = 0;

      state = {
        ...createEmptyCaptureState(),
        stream,
        context,
        source,
        processor,
        gain,
        started: true,
        mode: "pcm",
      };

      processor.onaudioprocess = (event) => {
        if (!state.started || disposed) {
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
        callbacks.onVolumeChange?.(normalized);

        const next = resampleToPcm16(input, context.sampleRate, OUTPUT_SAMPLE_RATE);
        state.pending = concatInt16(state.pending, next);

        while (state.pending.length >= CHUNK_SAMPLES) {
          const chunk = state.pending.slice(0, CHUNK_SAMPLES);
          state.pending = state.pending.slice(CHUNK_SAMPLES);
          emitChunk(chunk);
        }
      };

      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);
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
      stopMediaTracks(stream);
      await context.close().catch(() => undefined);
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

    try {
      recorder.start();
    } catch (err) {
      stopMediaTracks(stream);
      await context.close().catch(() => undefined);
      throw err instanceof Error ? err : new Error(String(err));
    }

    state = {
      ...createEmptyCaptureState(),
      stream,
      context,
      started: true,
      mode: "recorder",
      recorder: recorderState,
    };
  };

  return {
    start,
    stop,
    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      await stop();
    },
  };
}
