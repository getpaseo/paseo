import { AudioCaptureStartError, type AudioCaptureStartFailure } from "@/audio";
import { microphoneOwners, type MicrophoneClaim } from "@/audio/microphone-owners";
import { resampleToPcm16 } from "@/audio/pcm";
import { isElectronRuntime } from "@/desktop/host";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { parsePcm16Wav } from "@/utils/pcm16-wav";
import {
  type CaptureAttempt,
  CaptureLifecycle,
  type CaptureStopHandle,
} from "./audio-source-lifecycle";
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
  drainStopHandle: CaptureStopHandle | null;
}

/** The microphone claim each open stream holds, released when its tracks stop. */
const streamClaims = new WeakMap<MediaStream, MicrophoneClaim>();

const int16ToUint8 = (pcm: Int16Array) =>
  new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);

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
  streamClaims.get(stream)?.release();
}

async function closeAudioContext(context: AudioContext): Promise<void> {
  try {
    await context.close();
  } catch {}
}

async function requestMicrophone(): Promise<MediaStream> {
  // Dictation takes the microphone from a plugin recording before it opens its own stream.
  const claim = await microphoneOwners.claimForApp();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        noiseSuppression: true,
        echoCancellation: true,
        autoGainControl: true,
      },
    });
    streamClaims.set(stream, claim);
    return stream;
  } catch (error) {
    claim.release();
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
      const floatPcm = Float32Array.from(parsedWav.samples, (sample) => sample / 32768);
      emitPcmSegments(resampleToPcm16(floatPcm, parsedWav.sampleRate, OUTPUT_SAMPLE_RATE));
      return;
    }

    const maybePromise = context.decodeAudioData(arrayBuffer);
    const decoded =
      maybePromise && typeof maybePromise.then === "function"
        ? await maybePromise
        : await new Promise<AudioBuffer>((resolve, reject) =>
            context.decodeAudioData(arrayBuffer, resolve, reject),
          );
    if (!shouldFlush()) return;
    emitPcmSegments(
      resampleToPcm16(decoded.getChannelData(0), decoded.sampleRate, OUTPUT_SAMPLE_RATE),
    );
  } catch (err) {
    if (shouldFlush()) onError?.(err instanceof Error ? err : new Error(String(err)));
  }
}

function createMediaRecorderSession(
  stream: MediaStream,
  options?: { onStart?: () => void },
): RecorderSession {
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
  if (options?.onStart) {
    recorder.addEventListener("start", options.onStart, { once: true });
  }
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
    ignoreErrors(() => {
      if (recorder.state === "recording") recorder.stop();
    });
    void stoppedPromise.catch(() => undefined);
    throw err;
  }

  return { recorder, stoppedPromise };
}

async function disposeCapture(
  capture: ActiveWebCapture,
  options: {
    releaseLive: (() => Promise<void>) | null;
    drain?: {
      canDrain: () => boolean;
      emitPcmSegments: (pcm: Int16Array) => void;
      onError: ((err: Error) => void) | undefined;
    };
  },
): Promise<void> {
  capture.detachEndedListeners();
  // Step 1: Detach PCM intake so zero freshly unmuted audio bleeds into the recording.
  if (options.drain) {
    // Keep `processor.onaudioprocess` attached while disconnecting the microphone source
    // so already-queued ScriptProcessorNode callbacks still drain cleanly before teardown.
    if (capture.source) ignoreErrors(() => capture.source!.disconnect());
  } else {
    disconnectAudioNodes(capture.processor, capture.source, capture.gain);
  }
  if (capture.recorder) {
    const { recorder, stoppedPromise } = capture.recorder;
    ignoreErrors(() => {
      if (recorder.state === "recording") recorder.stop();
    });
    if (!options.drain) {
      void stoppedPromise.catch(() => undefined);
    }
  }

  // Step 2: Release output mute and await bounded settlement while mic tracks are still live
  // (keeping Bluetooth HFP / PipeWire headset-head-unit active during unmute).
  await options.releaseLive?.();

  // Step 3: Close microphone tracks, finish any recorder decode, and close AudioContext.
  stopStreamTracks(capture.stream);
  if (capture.recorder && options.drain) {
    await finalizeRecorderStoppedPromise(
      capture.recorder.stoppedPromise,
      capture.context,
      options.drain.emitPcmSegments,
      options.drain.canDrain,
      options.drain.onError,
    );
  }
  await closeAudioContext(capture.context);
  if (options.drain) {
    disconnectAudioNodes(capture.processor, null, capture.gain);
  }
}

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  const lifecycle = new CaptureLifecycle({
    onVolumeChange: config.onVolumeChange,
    onPausedChange: config.onPausedChange,
    onCaptureLive: config.onCaptureLive,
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
    const snapshot = activeCapture;
    activeCapture = null;

    try {
      if (!snapshot) {
        await stopHandle.releaseLive?.();
        return;
      }
      if (!discard) {
        snapshot.drainStopHandle = stopHandle;
      }
      await disposeCapture(snapshot, {
        releaseLive: stopHandle.releaseLive,
        drain: discard
          ? undefined
          : { canDrain: () => stopHandle.canDrain(), emitPcmSegments, onError: config.onError },
      });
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

    const prior = activeCapture;
    activeCapture = null;
    if (prior) {
      await disposeCapture(prior, { releaseLive: attempt.releasePriorLive });
      lifecycle.assertStartCurrent(attempt);
    } else if (attempt.releasePriorLive) {
      await attempt.releasePriorLive();
      lifecycle.assertStartCurrent(attempt);
    }

    let stream: MediaStream;
    let context: AudioContext;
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

    try {
      context = new AudioContextCtor();
    } catch (error) {
      stopStreamTracks(stream);
      lifecycle.failStart(attempt);
      throw error;
    }

    const commitSession = (
      nodes: {
        source: MediaStreamAudioSourceNode | null;
        processor: ScriptProcessorNode | null;
        gain: GainNode | null;
      },
      recorder: RecorderSession | null,
    ): ActiveWebCapture => {
      const session: ActiveWebCapture = {
        stream,
        context,
        ...nodes,
        detachEndedListeners: () => {},
        pending: new Int16Array(0),
        recorder,
        drainStopHandle: null,
      };
      activeCapture = session;
      lifecycle.commitStart(attempt);
      session.detachEndedListeners = watchStreamEnded(stream, attempt);
      return session;
    };

    // Build PCM nodes in local variables and commit active state atomically only after connect().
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

      const session = commitSession({ source, processor, gain }, null);
      processor.onaudioprocess = (event) => {
        const isActiveSession = lifecycle.isActive(attempt) && activeCapture === session;
        const isDrainingSession =
          !isActiveSession && (session.drainStopHandle?.canDrain() ?? false);
        if (!isActiveSession && !isDrainingSession) return;
        const input = event.inputBuffer.getChannelData(0);
        if (isActiveSession) {
          if (input.length > 0) {
            lifecycle.reportCaptureLive(attempt);
          }
          let sumSquares = 0;
          for (let i = 0; i < input.length; i += 1) sumSquares += input[i] * input[i];
          lifecycle.reportVolume(
            Math.min(1, Math.max(0, Math.sqrt(sumSquares / Math.max(1, input.length)) * 2)),
            attempt,
          );
        }

        session.pending = concatInt16(
          session.pending,
          resampleToPcm16(input, context.sampleRate, OUTPUT_SAMPLE_RATE),
        );
        while (session.pending.length >= CHUNK_SAMPLES) {
          config.onPcmSegment(int16ToUint8(session.pending.slice(0, CHUNK_SAMPLES)));
          session.pending = session.pending.slice(CHUNK_SAMPLES);
        }
      };
      return;
    } catch {
      disconnectAudioNodes(processor, source, gain);
    }

    try {
      let recorderStarted = false;
      const recording = createMediaRecorderSession(stream, {
        onStart: () => {
          recorderStarted = true;
          lifecycle.reportCaptureLive(attempt);
        },
      });
      commitSession({ source: null, processor: null, gain: null }, recording);
      if (recorderStarted) {
        lifecycle.reportCaptureLive(attempt);
      }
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
