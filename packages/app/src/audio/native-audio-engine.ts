import type {
  AudioCaptureStartOptions,
  AudioCaptureStopOptions,
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
  AudioPlaybackSource,
} from "./audio-engine-types";

import { microphonePermissionDenied } from "./audio-engine-types";
import { microphoneOwners, type MicrophoneClaim, type MicrophoneOwners } from "./microphone-owners";
import { createNativeEngineLease, type NativeEngineLease } from "./native-engine-lease";
import { createPlaybackQueue } from "./playback";
import type { PlaybackSession } from "./playback-session";
import { playPcm16 } from "./pcm";

interface NativeSubscription {
  remove(): void;
}

interface MicrophonePermission {
  granted: boolean;
}

export interface TwoWayAudioStopOptions {
  signal?: AbortSignal;
}

/** The surface of `@getpaseo/expo-two-way-audio` the engine drives. */
export interface TwoWayAudioModule {
  initialize(): Promise<boolean>;
  tearDown(): void;
  /** Starts conversation capture. Resolves `true` once the device is open. */
  startRecording(): boolean | Promise<boolean>;
  /** Rejects when the device cannot be opened; a rejection that is an `AudioCaptureStartError` keeps its reason. */
  startDictation(inputDeviceId?: string | null): boolean | Promise<boolean>;
  /** Stops capture and drains in-flight frames unless `options?.signal` aborts. */
  stopRecording(options?: TwoWayAudioStopOptions): Promise<void>;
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
}

export interface NativeAudioEngineDeps {
  native: TwoWayAudioModule & Parameters<typeof playPcm16>[3];
  /** Plays encoded audio (wav, mp3, ...) through the platform player. */
  playEncodedAudio(bytes: Uint8Array, mimeType: string, signal: AbortSignal): Promise<number>;
  /** The OS session around `playEncodedAudio`. App-wide, like the microphone owners. */
  playbackSession?: PlaybackSession;
  /** Defaults to the app-wide owners; tests pass their own. */
  microphoneOwners?: MicrophoneOwners;
}

type CaptureState =
  | { kind: "idle" }
  | { kind: "active" }
  | { kind: "stopping"; abort: AbortController; done: Promise<void> };

function createAbortedSignal(): AbortSignal {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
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
  const owners = deps.microphoneOwners ?? microphoneOwners;
  // Plugin recordings claim the microphone in the plugin recorder, which may be refused.
  const claimsForApp = options?.microphoneOwner !== "plugin";
  // Held by the active capture, from its start until the recorder has stopped.
  let captureClaim: MicrophoneClaim | null = null;
  function releaseCaptureClaim(): void {
    captureClaim?.release();
    captureClaim = null;
  }

  const refs: {
    initialized: boolean;
    capture: CaptureState;
    muted: boolean;
    destroyed: boolean;
  } = {
    initialized: false,
    capture: { kind: "idle" },
    muted: false,
    destroyed: false,
  };

  const isCaptureActive = (): boolean => refs.capture.kind !== "idle";
  const isCaptureRunning = (): boolean => refs.capture.kind === "active";

  const microphoneSubscription = native.addExpoTwoWayAudioEventListener(
    "onMicrophoneData",
    (event: { data: Uint8Array }) => {
      if (
        refs.destroyed ||
        refs.capture.kind === "idle" ||
        refs.muted ||
        (refs.capture.kind === "stopping" && refs.capture.abort.signal.aborted)
      ) {
        return;
      }
      callbacks.onCaptureData(event.data);
    },
  );
  const volumeSubscription = native.addExpoTwoWayAudioEventListener(
    "onInputVolumeLevelData",
    (event: { data: number }) => {
      if (refs.destroyed || refs.capture.kind !== "active") {
        return;
      }
      const level = refs.muted ? 0 : event.data;
      callbacks.onVolumeLevel(level);
    },
  );
  const interruptionSubscription = native.addExpoTwoWayAudioEventListener(
    "onAudioInterruption",
    (event: { data: string }) => {
      if (refs.destroyed) {
        return;
      }
      if (event.data === "capture_paused" || event.data === "capture_resumed") {
        if (refs.capture.kind === "active") {
          callbacks.onCaptureAvailabilityChange?.(event.data === "capture_resumed");
        }
        return;
      }
      // iOS stops the recorder when an interruption begins and sends "ended" only if capture may
      // resume. App capture waits for that; a plugin recording ends at "began" so it never hangs.
      const endsCapture = event.data === "blocked" || (event.data === "began" && !claimsForApp);
      if (!endsCapture) {
        return;
      }
      const wasCaptureActive = refs.capture.kind === "active";
      if (refs.capture.kind === "stopping") {
        refs.capture.abort.abort();
      }
      refs.capture = { kind: "idle" };
      refs.muted = false;
      releaseCaptureClaim();
      callbacks.onVolumeLevel(0);
      if (wasCaptureActive) {
        callbacks.onInterruption?.();
      }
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
        await deps.playbackSession?.settled();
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
    if (isCaptureActive() || playback.isPlaying()) {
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

  async function waitForPendingStop(): Promise<void> {
    while (refs.capture.kind === "stopping") {
      await refs.capture.done;
      if (refs.destroyed) {
        throw new Error("Audio engine destroyed");
      }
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
    await deps.playbackSession?.begin();
    return deps.playEncodedAudio(bytes, audio.type, signal);
  }
  const playback = createPlaybackQueue(playAudio, () => {
    releaseSessionIfIdle();
    void deps.playbackSession?.end().catch(() => undefined);
  });

  return {
    async initialize() {
      await ensureInitialized();
    },

    async destroy() {
      if (refs.destroyed) {
        return;
      }
      refs.destroyed = true;
      try {
        playback.destroy();
        if (refs.capture.kind === "stopping") {
          refs.capture.abort.abort();
          await refs.capture.done;
        } else if (refs.capture.kind === "active") {
          refs.capture = { kind: "idle" };
          await native.stopRecording({ signal: createAbortedSignal() });
        }
        refs.muted = false;
        callbacks.onVolumeLevel(0);
      } finally {
        releaseCaptureClaim();
        microphoneSubscription.remove();
        volumeSubscription.remove();
        interruptionSubscription.remove();
        if (refs.initialized) {
          refs.initialized = false;
          releaseNativeEngine();
        }
      }
    },

    async startCapture(startOptions?: AudioCaptureStartOptions) {
      if (refs.destroyed) {
        throw new Error("Audio engine destroyed");
      }
      await waitForPendingStop();
      if (isCaptureRunning()) {
        return;
      }

      await ensureMicrophonePermission();
      await ensureInitialized();
      if (refs.destroyed) {
        throw new Error("Audio engine destroyed");
      }
      // A plugin recording stops before this capture starts; stopping it afterwards would stop
      // the one native recorder this capture shares.
      let claim = claimsForApp ? await owners.claimForApp() : null;
      try {
        await waitForPendingStop();
        // A sound that began before this claim may still be switching the session to playback.
        await deps.playbackSession?.settled();
        if (refs.destroyed) {
          throw new Error("Audio engine destroyed");
        }
        if (isCaptureRunning()) {
          return;
        }
        const isRecording = await (options?.captureMode === "dictation"
          ? native.startDictation(startOptions?.inputDeviceId)
          : native.startRecording());
        if (refs.destroyed) {
          // The device opened for an engine that no longer exists; give its capture back.
          await native.stopRecording({ signal: createAbortedSignal() });
          throw new Error("Audio engine destroyed");
        }
        if (!isRecording) {
          throw new Error("Microphone capture could not start.");
        }
        refs.capture = { kind: "active" };
        // Two starts at once end up as one capture, which keeps one claim.
        releaseCaptureClaim();
        captureClaim = claim;
        claim = null;
      } finally {
        // Only a capture that started keeps the claim.
        claim?.release();
      }
    },

    async stopCapture(stopOptions?: AudioCaptureStopOptions) {
      const discard = stopOptions?.discard ?? false;
      if (refs.capture.kind === "stopping") {
        if (discard) {
          refs.capture.abort.abort();
        }
        await refs.capture.done;
        return;
      }
      if (refs.capture.kind !== "active") {
        refs.muted = false;
        callbacks.onVolumeLevel(0);
        callbacks.onCaptureAvailabilityChange?.(true);
        releaseSessionIfIdle();
        return;
      }

      const stopAbort = new AbortController();
      if (discard) {
        stopAbort.abort();
      }

      let finishStopping!: () => void;
      const done = new Promise<void>((resolve) => {
        finishStopping = resolve;
      });
      const stoppingState: CaptureState = { kind: "stopping", abort: stopAbort, done };
      // Publish the complete stopping state (controller + completion promise) before invoking
      // any external callbacks so a reentrant stopCapture/startCapture/destroy sees it atomically.
      refs.capture = stoppingState;
      // This stop gives back its own claim: a later capture may hold a new one by then.
      const claim = captureClaim;
      captureClaim = null;

      try {
        callbacks.onVolumeLevel(0);
        callbacks.onCaptureAvailabilityChange?.(true);
        await native.stopRecording({ signal: stopAbort.signal });
      } finally {
        if (refs.capture === stoppingState) {
          refs.capture = { kind: "idle" };
        }
        refs.muted = false;
        // Released once the recorder has stopped, so a plugin cannot start before it does.
        claim?.release();
        releaseSessionIfIdle();
        finishStopping();
      }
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
