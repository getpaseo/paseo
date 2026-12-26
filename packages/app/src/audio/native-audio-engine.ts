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

interface TwoWayAudioEvents {
  onMicrophoneData: { data: Uint8Array };
  onInputVolumeLevelData: { data: number };
  onAudioInterruption: { data: string };
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  /** Opens capture (`true`) or closes it (`false`) during cancelled-start cleanup. */
  toggleRecording(value: boolean): boolean | Promise<boolean>;
  /** Stops capture and settles only once every in-flight microphone frame has been delivered to JS. */
  stopRecording(options?: { signal?: AbortSignal }): Promise<void>;
  /** Rejects when the device cannot be opened; a rejection that is an `AudioCaptureStartError` keeps its reason. */
  startDictation(): boolean | Promise<boolean>;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  getMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  requestMicrophonePermissionsAsync(): Promise<MicrophonePermission>;
  addExpoTwoWayAudioEventListener<K extends keyof TwoWayAudioEvents>(
    event: K,
    listener: (event: TwoWayAudioEvents[K]) => void,
  ): NativeSubscription;
}

/** Raw `@getpaseo/expo-two-way-audio` module surface whose synchronous stop emits `onRecordingChange`. */
export interface ExpoTwoWayAudioNativeModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  toggleRecording(value: boolean): boolean;
  startDictation(): boolean;
  releaseAudioSession(): void;
  playPCMData(data: Uint8Array): void;
  resumePlayback(): void;
  stopPlayback(): void;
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

// Preserve module identity so voice and dictation share one NativeEngineLease (#4147).
const expoAdapters = new WeakMap<
  ExpoTwoWayAudioNativeModule,
  TwoWayAudioModule & Pick<ExpoTwoWayAudioNativeModule, "resumePlayback" | "stopPlayback">
>();

export function adaptExpoTwoWayAudio(
  raw: ExpoTwoWayAudioNativeModule,
): TwoWayAudioModule & Pick<ExpoTwoWayAudioNativeModule, "resumePlayback" | "stopPlayback"> {
  const existing = expoAdapters.get(raw);
  if (existing) {
    return existing;
  }

  const adapted: TwoWayAudioModule &
    Pick<ExpoTwoWayAudioNativeModule, "resumePlayback" | "stopPlayback"> = {
    initialize: () => raw.initialize(),
    tearDown: () => raw.tearDown(),
    toggleRecording: (value) => raw.toggleRecording(value),
    startDictation: () => raw.startDictation(),
    releaseAudioSession: () => raw.releaseAudioSession(),
    playPCMData: (data) => raw.playPCMData(data),
    resumePlayback: () => raw.resumePlayback(),
    stopPlayback: () => raw.stopPlayback(),
    getMicrophonePermissionsAsync: () => raw.getMicrophonePermissionsAsync(),
    requestMicrophonePermissionsAsync: () => raw.requestMicrophonePermissionsAsync(),
    addExpoTwoWayAudioEventListener: (event, listener) =>
      raw.addExpoTwoWayAudioEventListener(
        event as "onMicrophoneData",
        listener as (event: { data: Uint8Array }) => void,
      ),
    stopRecording(options?: { signal?: AbortSignal }): Promise<void> {
      if (options?.signal?.aborted) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          subscription.remove();
          options?.signal?.removeEventListener("abort", finish);
          resolve();
        };
        const subscription = raw.addExpoTwoWayAudioEventListener(
          "onRecordingChange",
          (event: { data: boolean }) => {
            if (!event.data) {
              finish();
            }
          },
        );
        options?.signal?.addEventListener("abort", finish, { once: true });
        try {
          // Expo iOS/Android toggleRecording(false) returns synchronously while queued
          // onMicrophoneData events sit ahead of onRecordingChange(false) on the FIFO queue.
          raw.toggleRecording(false);
        } catch (error) {
          if (!settled) {
            settled = true;
            subscription.remove();
            options?.signal?.removeEventListener("abort", finish);
            reject(error);
          }
        }
      });
    },
  };

  expoAdapters.set(raw, adapted);
  return adapted;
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

  let stopAbortController: AbortController | null = null;
  const isCaptureActive = (): boolean => refs.captureState === "active";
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
      stopAbortController?.abort();
      try {
        playback.destroy();
        if (refs.stoppingPromise) {
          await refs.stoppingPromise.catch(() => undefined);
        } else if (refs.captureState === "active") {
          refs.captureState = "idle";
          await native.stopRecording();
        }
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        microphoneSubscription.remove();
        volumeSubscription.remove();
        interruptionSubscription.remove();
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
        await native.stopRecording();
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
      const abortController = new AbortController();
      stopAbortController = abortController;
      const stopPromise = (async () => {
        try {
          await native.stopRecording({ signal: abortController.signal });
        } finally {
          if (stopAbortController === abortController) {
            stopAbortController = null;
          }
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
