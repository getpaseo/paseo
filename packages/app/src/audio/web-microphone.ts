import { isElectronRuntime } from "@/desktop/host";
import { AudioCaptureStartError } from "./audio-engine-types";
import { resampleToPcm16 } from "./pcm";

/** Browser microphone capture shared by voice mode, composer dictation and plugin recordings. */

export const CAPTURE_SAMPLE_RATE = 16000;

export function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") {
    return null;
  }
  const browserWindow = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  return browserWindow.AudioContext ?? browserWindow.webkitAudioContext ?? null;
}

/** Throws `AudioCaptureStartError` when this browser cannot capture; returns the context class. */
export function assertWebMicrophoneAvailable(): typeof AudioContext {
  if (typeof window !== "undefined" && window.isSecureContext === false && !isElectronRuntime()) {
    throw new AudioCaptureStartError(
      "insecureContext",
      `Microphone access requires HTTPS or localhost. Current origin: ${window.location.origin}`,
    );
  }
  const AudioContextCtor = getAudioContextCtor();
  if (
    typeof navigator === "undefined" ||
    typeof navigator.mediaDevices?.getUserMedia !== "function" ||
    !AudioContextCtor
  ) {
    throw new AudioCaptureStartError("unsupported", "Browser audio capture is unavailable.");
  }
  return AudioContextCtor;
}

/** Ask for the microphone, mapping browser refusals to `AudioCaptureStartError` reasons. */
export async function requestWebMicrophone(): Promise<MediaStream> {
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
    const name = (error as { name?: unknown } | null)?.name;
    const message = error instanceof Error ? error.message : String(error);
    if (name === "NotAllowedError" || name === "SecurityError") {
      throw new AudioCaptureStartError("permissionDenied", message, { cause: error });
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") {
      throw new AudioCaptureStartError("noMicrophone", message, { cause: error });
    }
    if (name === "NotSupportedError") {
      throw new AudioCaptureStartError("unsupported", message, { cause: error });
    }
    throw new AudioCaptureStartError("startFailed", message, { cause: error });
  }
}

export interface Pcm16CaptureCallbacks {
  /** Mono PCM16 at 16 kHz, one chunk per audio callback (about 85 ms at 48 kHz). */
  onPcm(pcm: Int16Array): void;
  /** RMS level of the same chunk, 0..1. */
  onVolumeLevel?(level: number): void;
}

export interface Pcm16Capture {
  /** Disconnect the graph. Leaves the stream's tracks and the context to the caller. */
  disconnect(): void;
}

/**
 * Feed `stream` through `context` and emit 16 kHz PCM16. Throws when the context cannot read
 * the stream (some stubbed test environments), so callers can fall back.
 */
export function connectPcm16Capture(
  context: AudioContext,
  stream: MediaStream,
  callbacks: Pcm16CaptureCallbacks,
): Pcm16Capture {
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const gain = context.createGain();
  gain.gain.value = 0;
  let connected = true;

  processor.onaudioprocess = (event) => {
    if (!connected) {
      return;
    }
    const input = event.inputBuffer.getChannelData(0);
    if (callbacks.onVolumeLevel) {
      let sumSquares = 0;
      for (let i = 0; i < input.length; i += 1) {
        sumSquares += input[i] * input[i];
      }
      const rms = Math.sqrt(sumSquares / Math.max(1, input.length));
      callbacks.onVolumeLevel(Math.min(1, Math.max(0, rms * 2)));
    }
    callbacks.onPcm(resampleToPcm16(input, context.sampleRate, CAPTURE_SAMPLE_RATE));
  };

  source.connect(processor);
  processor.connect(gain);
  gain.connect(context.destination);

  return {
    disconnect() {
      if (!connected) return;
      connected = false;
      processor.onaudioprocess = null;
      for (const node of [processor, source, gain]) {
        try {
          node.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    },
  };
}

export function stopMediaStream(stream: MediaStream | null): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // Best-effort teardown.
    }
  }
}
