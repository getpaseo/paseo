import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import { resampleToPcm16 } from "@/audio/pcm";
import { isElectronRuntime } from "@/desktop/host";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import { type CaptureAttempt, CaptureLifecycle } from "./audio-source-lifecycle";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";

const OUTPUT_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = OUTPUT_SAMPLE_RATE; // ~1s of 16 kHz mono PCM16
const DOM_START_ERROR_REASONS: Record<string, AudioCaptureStartFailure> = {
  NotAllowedError: "permissionDenied",
  NotFoundError: "noMicrophone",
  NotSupportedError: "unsupported",
};

interface RecorderSession {
  recorder: MediaRecorder;
  stoppedPromise: Promise<Blob>;
}

interface ActiveWebCapture {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode | null;
  processor: ScriptProcessorNode | null;
  gain: GainNode | null;
  detachEndedListeners: () => void;
  pending: Int16Array;
  recorder: RecorderSession | null;
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  return win.AudioContext || win.webkitAudioContext || null;
}

function concatInt16(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function int16ToFloat32(input: Int16Array): Float32Array {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 1) out[i] = input[i] / 32768;
  return out;
}

function int16ToUint8(pcm: Int16Array): Uint8Array {
  return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
}

function ignoreErrors(fn: () => void): void {
  try {
    fn();
  } catch {}
}

function disconnectAudioNodes(
  processor: ScriptProcessorNode | null,
  source: AudioNode | null,
  gain: AudioNode | null,
): void {
  if (processor) ignoreErrors(() => (processor.onaudioprocess = null));
  for (const node of [processor, source, gain]) {
    if (node) ignoreErrors(() => node.disconnect());
  }
}

function stopStreamTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) ignoreErrors(() => track.stop());
}

function stopMediaRecorderIfActive(recorder: MediaRecorder): void {
  ignoreErrors(() => {
    if (recorder.state === "recording") recorder.stop();
  });
}

async function closeAudioContext(context: AudioContext): Promise<void> {
  try {
    await context.close();
  } catch {}
}

async function decodeAudioData(context: AudioContext, buffer: ArrayBuffer): Promise<AudioBuffer> {
  const maybePromise = context.decodeAudioData(buffer);
  if (maybePromise && typeof maybePromise.then === "function") return maybePromise;
  return await new Promise<AudioBuffer>((resolve, reject) => {
    context.decodeAudioData(buffer, resolve, reject);
  });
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
    if (error instanceof DOMException && error.name in DOM_START_ERROR_REASONS) {
      throw new AudioCaptureStartError(DOM_START_ERROR_REASONS[error.name], error.message, {
        cause: error,
      });
    }
    throw error;
  }
}

async function finalizeRecorderStoppedPromise(
  stoppedPromise: Promise<Blob>,
  context: AudioContext,
  emitPcmSegments: (pcm: Int16Array) => void,
  shouldFlush: () => boolean,
  onError: ((err: Error) => void) | undefined,
): Promise<void> {
  try {
    const blob = await stoppedPromise;
    if (!shouldFlush()) return;
    const arrayBuffer = await blob.arrayBuffer();
    if (!shouldFlush() || arrayBuffer.byteLength === 0) return;

    const parsedWav = parsePcm16Wav(arrayBuffer);
    if (parsedWav) {
      emitPcmSegments(
        resampleToPcm16(
          int16ToFloat32(parsedWav.samples),
          parsedWav.sampleRate,
          OUTPUT_SAMPLE_RATE,
        ),
      );
      return;
    }

    const decoded = await decodeAudioData(context, arrayBuffer);
    if (!shouldFlush()) return;
    emitPcmSegments(
      resampleToPcm16(decoded.getChannelData(0), decoded.sampleRate, OUTPUT_SAMPLE_RATE),
    );
  } catch (err) {
    if (shouldFlush()) onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

function createMediaRecorderSession(stream: MediaStream): RecorderSession {
  const RecorderCtor =
    typeof window !== "undefined"
      ? (window as Window & { MediaRecorder?: typeof MediaRecorder }).MediaRecorder
      : undefined;
  if (!RecorderCtor) throw new Error("MediaRecorder unavailable");

  const recorder = new RecorderCtor(stream, {
    mimeType: "audio/webm;codecs=opus",
  } as MediaRecorderOptions);
  const audioChunks: Blob[] = [];
  let stoppedResolve: ((blob: Blob) => void) | null = null;
  let stoppedReject: ((error: unknown) => void) | null = null;
  const stoppedPromise = new Promise<Blob>((resolve, reject) => {
    stoppedResolve = resolve;
    stoppedReject = reject;
  });

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event?.data) audioChunks.push(event.data);
  };
  recorder.addEventListener("error", (event: Event) => stoppedReject?.(event));
  recorder.addEventListener("stop", () => {
    try {
      stoppedResolve?.(new Blob(audioChunks, { type: recorder.mimeType }));
    } catch (err) {
      stoppedReject?.(err);
    }
  });

  try {
    recorder.start();
  } catch (err) {
    stopMediaRecorderIfActive(recorder);
    void stoppedPromise.catch(() => undefined);
    throw err;
  }

  return { recorder, stoppedPromise };
}

function disconnectCapture(capture: ActiveWebCapture): void {
  capture.detachEndedListeners();
  disconnectAudioNodes(capture.processor, capture.source, capture.gain);
  stopStreamTracks(capture.stream);
}

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  const lifecycle = new CaptureLifecycle({
    onVolumeChange: config.onVolumeChange,
    onPausedChange: config.onPausedChange,
  });

  let activeCapture: ActiveWebCapture | null = null;
  let destroyed = false;

  function emitPcmSegments(pcm: Int16Array): void {
    let pending = pcm;
    while (pending.length >= CHUNK_SAMPLES) {
      config.onPcmSegment(int16ToUint8(pending.slice(0, CHUNK_SAMPLES)));
      pending = pending.slice(CHUNK_SAMPLES);
    }
    if (pending.length > 0) config.onPcmSegment(int16ToUint8(pending));
  }

  function watchStreamEnded(stream: MediaStream, attempt: CaptureAttempt): () => void {
    const tracks = stream.getAudioTracks();
    let handled = false;
    const handleEnded = () => {
      if (handled || !lifecycle.isActive(attempt)) return;
      handled = true;
      void stop({ discard: true }).catch(() => undefined);
      config.onInterruption?.();
    };
    for (const track of tracks) track.addEventListener("ended", handleEnded);
    return () => {
      handled = true;
      for (const track of tracks) track.removeEventListener("ended", handleEnded);
    };
  }

  async function stop(options?: DictationAudioSourceStopOptions): Promise<void> {
    const discard = options?.discard ?? false;
    const stopHandle = lifecycle.beginStop({ discard });
    // Snapshot and clear active capture synchronously before any await so a fast next
    // start() owns fresh state and cannot be clobbered when this teardown completes.
    const snapshot = activeCapture;
    activeCapture = null;

    try {
      if (!snapshot) return;

      disconnectCapture(snapshot);
      if (snapshot.recorder) {
        stopMediaRecorderIfActive(snapshot.recorder.recorder);
        if (!discard) {
          await finalizeRecorderStoppedPromise(
            snapshot.recorder.stoppedPromise,
            snapshot.context,
            emitPcmSegments,
            () => stopHandle.canDrain(),
            config.onError,
          );
        } else {
          void snapshot.recorder.stoppedPromise.catch(() => undefined);
        }
      }

      await closeAudioContext(snapshot.context);
      if (stopHandle.canDrain() && snapshot.pending.length > 0) {
        config.onPcmSegment(int16ToUint8(snapshot.pending));
      }
    } finally {
      stopHandle.finish();
    }
  }

  async function start(): Promise<void> {
    if (destroyed) throw new Error("Dictation audio source has been destroyed.");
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

    const attempt = lifecycle.beginStart();

    // Release any prior active capture cleanly before opening a new microphone.
    const prior = activeCapture;
    activeCapture = null;
    if (prior) {
      disconnectCapture(prior);
      if (prior.recorder) {
        stopMediaRecorderIfActive(prior.recorder.recorder);
        void prior.recorder.stoppedPromise.catch(() => undefined);
      }
      await closeAudioContext(prior.context);
      lifecycle.assertStartCurrent(attempt);
    }

    let stream: MediaStream;
    try {
      stream = await requestMicrophone();
    } catch (error) {
      if (!lifecycle.isStartCurrent(attempt)) throw new AttemptCancelledError();
      lifecycle.failStart(attempt);
      throw error;
    }

    if (!lifecycle.isStartCurrent(attempt)) {
      stopStreamTracks(stream);
      throw new AttemptCancelledError();
    }

    let context: AudioContext;
    try {
      context = new AudioContextCtor();
    } catch (error) {
      stopStreamTracks(stream);
      lifecycle.failStart(attempt);
      throw error;
    }

    // Create PCM nodes in local variables and commit active state atomically only after connect().
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let gain: GainNode | null = null;
    try {
      source = context.createMediaStreamSource(stream);
      processor = context.createScriptProcessor(4096, 1, 1);
      gain = context.createGain();
      gain.gain.value = 0;

      source.connect(processor);
      processor.connect(gain);
      gain.connect(context.destination);

      const session: ActiveWebCapture = {
        stream,
        context,
        source,
        processor,
        gain,
        detachEndedListeners: () => {},
        pending: new Int16Array(0),
        recorder: null,
      };
      processor.onaudioprocess = (event) => {
        if (!lifecycle.isActive(attempt) || activeCapture !== session) return;
        const input = event.inputBuffer.getChannelData(0);
        let sumSquares = 0;
        for (let i = 0; i < input.length; i += 1) sumSquares += input[i] * input[i];
        lifecycle.reportVolume(
          Math.min(1, Math.max(0, Math.sqrt(sumSquares / Math.max(1, input.length)) * 2)),
          attempt,
        );

        session.pending = concatInt16(
          session.pending,
          resampleToPcm16(input, context.sampleRate, OUTPUT_SAMPLE_RATE),
        );
        while (session.pending.length >= CHUNK_SAMPLES) {
          config.onPcmSegment(int16ToUint8(session.pending.slice(0, CHUNK_SAMPLES)));
          session.pending = session.pending.slice(CHUNK_SAMPLES);
        }
      };

      activeCapture = session;
      lifecycle.commitStart(attempt);
      session.detachEndedListeners = watchStreamEnded(stream, attempt);
      return;
    } catch {
      disconnectAudioNodes(processor, source, gain);
    }

    // Fall back to MediaRecorder when MediaStreamAudioSourceNode is unavailable.
    try {
      const recorder = createMediaRecorderSession(stream);
      const session: ActiveWebCapture = {
        stream,
        context,
        source: null,
        processor: null,
        gain: null,
        detachEndedListeners: () => {},
        pending: new Int16Array(0),
        recorder,
      };
      activeCapture = session;
      lifecycle.commitStart(attempt);
      session.detachEndedListeners = watchStreamEnded(stream, attempt);
    } catch (error) {
      stopStreamTracks(stream);
      await closeAudioContext(context);
      if (!lifecycle.isStartCurrent(attempt)) throw new AttemptCancelledError();
      lifecycle.failStart(attempt);
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  return {
    start,
    stop,
    async destroy(): Promise<void> {
      if (destroyed) return;
      destroyed = true;
      await stop({ discard: true });
    },
    getVolume: () => lifecycle.getVolume(),
    isPaused: () => lifecycle.isPaused(),
  };
}
