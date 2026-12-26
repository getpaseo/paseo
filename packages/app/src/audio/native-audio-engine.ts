import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { microphonePermissionDenied } from "./audio-engine-types";
import { createNativeEngineLease, type NativeEngineLease } from "./native-engine-lease";
import { createPlaybackQueue } from "./playback";
import { playPcm16 } from "./pcm";

interface NativeSubscription {
  remove(): void;
}

interface MicrophonePermission {
  granted: boolean;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  /** May return a promise: `true` settles once the device is open, `false` once it has closed. */
  toggleRecording(value: boolean): boolean | Promise<boolean>;
  /** Rejects when the device cannot be opened; a rejection that is an `AudioCaptureStartError` keeps its reason. */
  startDictation(): boolean | Promise<boolean>;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  getMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  addExpoTwoWayAudioEventListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): NativeSubscription;
  addExpoTwoWayAudioEventListener(
    event: "onRecordingChange",
    listener: (event: { data: boolean }) => void,
  ): NativeSubscription;
}

export interface NativeAudioEngineDeps {
  native: TwoWayAudioModule & Parameters<typeof playPcm16>[3];
  /** Plays encoded audio (wav, mp3, ...) through the platform player. */
  playEncodedAudio(
    bytes: Uint8Array,
    mimeType: string,
    signal: AbortSignal,
    context: { isCaptureActive(): boolean },
  ): Promise<number>;
}

// Voice mode and dictation each create an engine, but the native module holds a single engine
// per app. Every JS engine on the same module shares one lease, so one engine's teardown
// cannot free the native engine another still uses (#4147).
const leases = new WeakMap<TwoWayAudioModule, NativeEngineLease>();

function leaseFor(native: TwoWayAudioModule): NativeEngineLease {
  let lease = leases.get(native);
  if (!lease) {
    lease = createNativeEngineLease(native);
    leases.set(native, lease);
  }
  return lease;
}

export function createNativeAudioEngine(
  deps: NativeAudioEngineDeps,
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  const { native } = deps;
  const lease = leaseFor(native);

  const refs: {
    initialized: boolean;
    captureState: "idle" | "active" | "stopping";
    stoppingPromise: Promise<void> | null;
    muted: boolean;
    destroyed: boolean;
  } = {
    initialized: false,
    captureState: "idle",
    stoppingPromise: null,
    muted: false,
    destroyed: false,
  };

  let resolveStopDrain: (() => void) | null = null;
  function completeStopDrain(): void {
    const resolve = resolveStopDrain;
    if (!resolve) {
      return;
    }
    resolveStopDrain = null;
    resolve();
  }

  const isCaptureActive = (): boolean => refs.captureState === "active";
  const recordingChangeSubscription = native.addExpoTwoWayAudioEventListener(
    "onRecordingChange",
    (event: { data: boolean }) => {
      if (!event.data) {
        completeStopDrain();
      }
    },
  );
  const microphoneSubscription = native.addExpoTwoWayAudioEventListener(
    "onMicrophoneData",
    (event: { data: Uint8Array }) => {
      if (refs.destroyed || refs.captureState === "idle" || refs.muted) {
        return;
      }
      const pcm = event.data;
      callbacks.onCaptureData(pcm);
    },
  );
  const volumeSubscription = native.addExpoTwoWayAudioEventListener(
    "onInputVolumeLevelData",
    (event: { data: number }) => {
      if (refs.destroyed || refs.captureState !== "active") {
        return;
      }
      const level = refs.muted ? 0 : event.data;
      callbacks.onVolumeLevel(level);
    },
  );
  const interruptionSubscription = native.addExpoTwoWayAudioEventListener(
    "onAudioInterruption",
    (event: { data: string }) => {
      if (event.data === "capture_paused" || event.data === "capture_resumed") {
        if (!refs.destroyed && refs.captureState === "active") {
          callbacks.onCaptureAvailabilityChange?.(event.data === "capture_resumed");
        }
        return;
      }
      if (event.data !== "blocked") {
        return;
      }
      if (refs.destroyed || refs.captureState !== "active") {
        return;
      }
      refs.captureState = "idle";
      refs.muted = false;
      callbacks.onVolumeLevel(0);
      callbacks.onInterruption?.();
    },
  );

  let initializing: Promise<void> | null = null;
  async function ensureInitialized(): Promise<void> {
    if (refs.destroyed) {
      throw new Error("Audio engine destroyed");
    }
    if (refs.initialized) {
      return;
    }
    initializing ??= (async () => {
      try {
        await lease.acquire();
        if (refs.destroyed) {
          releaseNativeEngine();
          throw new Error("Audio engine destroyed");
        }
        refs.initialized = true;
      } finally {
        initializing = null;
      }
    })();
    await initializing;
  }

  /**
   * Release the OS audio session as soon as we are neither capturing nor playing.
   * Holding it keeps the user's background music paused — on iOS the non-mixing
   * `.playAndRecord` category survives backgrounding and is re-asserted on every
   * foreground, so an unreleased session means their music never comes back.
   */
  function releaseSessionIfIdle(): void {
    if (!refs.initialized || refs.destroyed) {
      return;
    }
    if (refs.captureState !== "idle" || playback.isPlaying()) {
      return;
    }
    // The wrapper no-ops on binaries whose native module predates this function.
    native.releaseAudioSession();
  }

  async function ensureMicrophonePermission(): Promise<void> {
    const permission = await native.getMicrophonePermissionsAsync().catch(() => null);
    if (permission?.granted) return;

    let cause: unknown;
    try {
      if ((await native.requestMicrophonePermissionsAsync()).granted) return;
    } catch (error) {
      cause = error;
    }
    throw microphonePermissionDenied(cause);
  }

  function releaseNativeEngine(): void {
    try {
      // Native keeps the session active while any wrapper is capturing or playing.
      native.releaseAudioSession();
    } finally {
      lease.release();
    }
  }

  async function playAudio(audio: AudioPlaybackSource, signal: AbortSignal): Promise<number> {
    const bytes = new Uint8Array(await audio.arrayBuffer());
    if (signal.aborted) throw new Error("Playback stopped");
    if (audio.type.startsWith("audio/pcm")) {
      await ensureInitialized();
      if (signal.aborted) throw new Error("Playback stopped");
      return playPcm16(bytes, audio.type, signal, native);
    }
    return deps.playEncodedAudio(bytes, audio.type, signal, {
      isCaptureActive: () => refs.captureState === "active",
    });
  }
  const playback = createPlaybackQueue(playAudio, releaseSessionIfIdle);

  return {
    async initialize() {
      await ensureInitialized();
    },

    async destroy() {
      if (refs.destroyed) {
        return;
      }
      refs.destroyed = true;
      completeStopDrain();
      try {
        playback.destroy();
        if (refs.stoppingPromise) {
          await refs.stoppingPromise.catch(() => undefined);
        } else if (refs.captureState === "active") {
          refs.captureState = "idle";
          await native.toggleRecording(false);
        }
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        microphoneSubscription.remove();
        volumeSubscription.remove();
        interruptionSubscription.remove();
        recordingChangeSubscription.remove();
        if (refs.initialized) {
          refs.initialized = false;
          releaseNativeEngine();
        }
      }
    },

    async startCapture() {
      if (isCaptureActive()) {
        return;
      }

      await ensureMicrophonePermission();
      await ensureInitialized();
      if (refs.destroyed) {
        throw new Error("Audio engine destroyed");
      }
      if (isCaptureActive()) {
        return;
      }
      const isRecording = await (options?.captureMode === "dictation"
        ? native.startDictation()
        : native.toggleRecording(true));
      if (refs.destroyed) {
        // The device opened for an engine that no longer exists; give its capture back.
        await native.toggleRecording(false);
        throw new Error("Audio engine destroyed");
      }
      if (!isRecording) {
        throw new Error("Microphone capture could not start.");
      }
      refs.captureState = "active";
    },

    async stopCapture() {
      if (refs.stoppingPromise) {
        await refs.stoppingPromise;
        return;
      }
      if (refs.captureState !== "active") {
        refs.muted = false;
        callbacks.onVolumeLevel(0);
        callbacks.onCaptureAvailabilityChange?.(true);
        releaseSessionIfIdle();
        return;
      }

      // Keep accepting in-flight onMicrophoneData events until native stop settles.
      refs.captureState = "stopping";
      callbacks.onVolumeLevel(0);
      callbacks.onCaptureAvailabilityChange?.(true);
      const stopPromise = (async () => {
        try {
          const stopDrainPromise = new Promise<void>((resolve) => {
            resolveStopDrain = resolve;
          });
          const result = native.toggleRecording(false);
          if (isPromiseLike(result)) {
            // Async bridges (GPUI, held test stops) settle directly after native drain finishes.
            resolveStopDrain = null;
            await result;
          } else {
            // iOS/Android Expo toggleRecording(false) returns synchronously while queued
            // onMicrophoneData events sit ahead of onRecordingChange(false) on the same FIFO queue.
            await stopDrainPromise;
          }
        } finally {
          resolveStopDrain = null;
          if (refs.captureState === "stopping") {
            refs.captureState = "idle";
          }
          refs.muted = false;
          refs.stoppingPromise = null;
        }
      })();
      refs.stoppingPromise = stopPromise;
      await stopPromise;
      releaseSessionIfIdle();
    },

    toggleMute() {
      refs.muted = !refs.muted;
      if (refs.muted) {
        callbacks.onVolumeLevel(0);
      }
      return refs.muted;
    },

    isMuted() {
      return refs.muted;
    },

    play: playback.play,
    stop: playback.stop,
    clearQueue: playback.clearQueue,
    isPlaying: playback.isPlaying,
  };
}
