export interface AudioEngineCallbacks {
  onCaptureData(pcm: Uint8Array): void;
  onVolumeLevel(level: number): void;
  onInterruption?(): void;
  onCaptureAvailabilityChange?(available: boolean): void;
}

export interface AudioPlaybackSource {
  arrayBuffer(): Promise<ArrayBuffer>;
  size: number;
  type: string;
}

export interface AudioCaptureStartOptions {
  /** Preferred input device ID (`null` or omitted = system default). */
  inputDeviceId?: string | null;
}

export interface AudioCaptureStopOptions {
  /** Drop any in-flight native capture frames instead of draining them before stop resolves. */
  discard?: boolean;
}

export interface AudioEngine {
  initialize(): Promise<void>;
  destroy(): Promise<void>;

  startCapture(options?: AudioCaptureStartOptions): Promise<void>;
  stopCapture(options?: AudioCaptureStopOptions): Promise<void>;
  toggleMute(): boolean;
  isMuted(): boolean;

  play(audio: AudioPlaybackSource, signal?: AbortSignal): Promise<number>;
  stop(): void;
  clearQueue(): void;
  isPlaying(): boolean;
}

export interface AudioEngineOptions {
  traceLabel?: string;
  captureMode?: "conversation" | "dictation";
  /**
   * `"app"` (default) captures take the microphone from a plugin recording. `"plugin"` engines
   * skip that claim because the plugin recorder makes its own, which can be refused.
   */
  microphoneOwner?: "app" | "plugin";
}

export type AudioCaptureStartFailure =
  | "permissionDenied"
  | "insecureContext"
  | "unsupported"
  | "noMicrophone"
  | "startFailed";

export class AudioCaptureStartError extends Error {
  constructor(
    readonly reason: AudioCaptureStartFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AudioCaptureStartError";
  }
}

export function microphonePermissionDenied(cause?: unknown): AudioCaptureStartError {
  return new AudioCaptureStartError(
    "permissionDenied",
    "Allow microphone access in system settings and try again.",
    { cause },
  );
}
