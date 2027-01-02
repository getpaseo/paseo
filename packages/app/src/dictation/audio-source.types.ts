export type CaptureLiveCleanup = () => void | Promise<void>;

export interface DictationAudioSourceConfig {
  onPcmSegment: (pcm16: Uint8Array) => void;
  onVolumeChange?: (volume: number) => void;
  onPausedChange?: (isPaused: boolean) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
  /**
   * Called once per capture after the microphone is actively delivering audio.
   * Any returned cleanup is awaited after PCM intake is detached and before the
   * microphone stream/capture hardware is closed.
   */
  onCaptureLive?: () => CaptureLiveCleanup | void;
}

export interface DictationAudioSourceStartOptions {
  /** Preferred input device ID (`null` or omitted = system default). */
  inputDeviceId?: string | null;
}

export interface DictationAudioSourceStopOptions {
  /** Drop any buffered or encoded audio instead of delivering it to `onPcmSegment`. */
  discard?: boolean;
}

export interface DictationAudioSourceController {
  start(options?: DictationAudioSourceStartOptions): Promise<void>;
  stop(options?: DictationAudioSourceStopOptions): Promise<void>;
  destroy(): Promise<void>;
  getVolume(): number;
  isPaused(): boolean;
}
