import type { PluginRecordAudioFailure } from "@getpaseo/plugin/client";
import { AppState } from "react-native";
import { AudioCaptureStartError, createAudioEngine, type AudioEngine } from "@/audio";
import type { AudioEngineCallbacks, AudioEngineOptions } from "@/audio/audio-engine-types";
import { microphoneOwners, type MicrophoneOwners } from "@/audio/microphone-owners";
import { isNative } from "@/constants/platform";

export class RecordAudioError extends Error {
  constructor(
    readonly reason: PluginRecordAudioFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RecordAudioError";
  }
}

export interface RecordAudioDeps {
  createEngine(callbacks: AudioEngineCallbacks, options: AudioEngineOptions): AudioEngine;
  owners: MicrophoneOwners;
  /** Subscribes to app state changes; returns the unsubscribe. Unset where capture survives backgrounding. */
  onAppStateChange?(listener: (state: string) => void): () => void;
}

const defaultDeps: RecordAudioDeps = {
  createEngine: createAudioEngine,
  owners: microphoneOwners,
  // Android pauses the native recorder in the background without telling JS and iOS suspends
  // the app, so a recording there would go silent. A browser tab keeps recording.
  onAppStateChange: isNative
    ? (listener) => {
        const subscription = AppState.addEventListener("change", listener);
        return () => subscription.remove();
      }
    : undefined,
};

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function"
  );
}

/**
 * Plugin microphone recording: 16 kHz mono PCM16 chunks to `onPcm` until `signal` aborts.
 * Resolves when the caller's signal stops it; rejects with a `RecordAudioError` when it cannot
 * start or ends any other way (app capture took the microphone, the OS interrupted or paused it,
 * the app went to the background on iOS or Android, the plugin unloaded, or `onPcm` threw).
 */
export function createRecordAudio(lifetime: AbortSignal, deps: RecordAudioDeps = defaultDeps) {
  return (onPcm: (pcm: Uint8Array) => void, signal: AbortSignal): Promise<void> => {
    if (typeof onPcm !== "function") {
      return Promise.reject(new TypeError("recordAudio needs an onPcm callback"));
    }
    if (!isAbortSignal(signal)) {
      return Promise.reject(new TypeError("recordAudio needs an AbortSignal to stop recording"));
    }
    if (lifetime.aborted) {
      return Promise.reject(new RecordAudioError("stopped", "The plugin was unloaded"));
    }
    if (signal.aborted) {
      return Promise.resolve();
    }
    return record(onPcm, signal, lifetime, deps);
  };
}

function record(
  onPcm: (pcm: Uint8Array) => void,
  signal: AbortSignal,
  lifetime: AbortSignal,
  deps: RecordAudioDeps,
): Promise<void> {
  const claim = deps.owners.claimForPlugin(() =>
    end(
      new RecordAudioError(
        "interrupted",
        "Recording stopped because dictation or voice mode started",
      ),
    ),
  );
  if (!claim) {
    return Promise.reject(
      new RecordAudioError(
        "busy",
        "The microphone is in use by dictation, voice mode, or another plugin",
      ),
    );
  }

  let settle: { resolve(): void; reject(error: unknown): void } = {
    resolve: () => undefined,
    reject: () => undefined,
  };
  const settled = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  let engine: AudioEngine | null = null;
  let starting: Promise<void> = Promise.resolve();
  let ended: Promise<void> | null = null;

  async function teardown(failure: unknown): Promise<void> {
    signal.removeEventListener("abort", onSignalAbort);
    lifetime.removeEventListener("abort", onLifetimeAbort);
    stopWatchingAppState();
    const current = engine;
    engine = null;
    try {
      // A browser stream still being opened would otherwise outlive the teardown.
      await starting.catch(() => undefined);
      // `onPcm` gets nothing after the end, so there is nothing to drain.
      await current?.stopCapture({ discard: true }).catch(() => undefined);
      await current?.destroy().catch(() => undefined);
    } finally {
      claim?.release();
      if (failure === null) settle.resolve();
      else settle.reject(failure);
    }
  }

  // Every way a recording ends goes through here once: stop capture, free the engine,
  // give the microphone back, then settle.
  function end(error: unknown): Promise<void> {
    ended ??= teardown(error);
    return ended;
  }

  const onSignalAbort = () => void end(null);
  const onLifetimeAbort = () =>
    void end(new RecordAudioError("stopped", "The plugin was unloaded"));
  signal.addEventListener("abort", onSignalAbort, { once: true });
  lifetime.addEventListener("abort", onLifetimeAbort, { once: true });
  // "inactive" (app switcher, system sheets) keeps capturing; "background" stops it.
  const stopWatchingAppState =
    deps.onAppStateChange?.((state) => {
      if (state !== "background") return;
      void end(
        new RecordAudioError(
          "interrupted",
          "Recording stopped because the app went to the background",
        ),
      );
    }) ?? (() => undefined);

  engine = deps.createEngine(
    {
      onCaptureData(pcm) {
        if (ended) return;
        try {
          onPcm(pcm);
        } catch (error) {
          void end(error);
        }
      },
      onVolumeLevel() {},
      onInterruption() {
        void end(new RecordAudioError("interrupted", "The system interrupted the recording"));
      },
      onCaptureAvailabilityChange(available) {
        // Android silences the recorder while another app holds the microphone.
        if (available) return;
        void end(new RecordAudioError("interrupted", "The system paused the microphone"));
      },
    },
    { captureMode: "dictation", microphoneOwner: "plugin" },
  );

  starting = engine.startCapture();
  starting.catch((error: unknown) => {
    if (ended) return;
    const reason = error instanceof AudioCaptureStartError ? error.reason : "startFailed";
    const message = error instanceof Error ? error.message : "Microphone capture could not start";
    void end(new RecordAudioError(reason, message, { cause: error }));
  });

  return settled;
}
