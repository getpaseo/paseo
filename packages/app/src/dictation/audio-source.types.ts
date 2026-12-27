export type CaptureLiveCleanup = (() => void) | undefined;

export interface DictationAudioSourceConfig {
  onPcmSegment: (pcm16: Uint8Array) => void;
  onVolumeChange?: (volume: number) => void;
  onPausedChange?: (isPaused: boolean) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
  /**
   * Runs once per capture, when the microphone delivers its first audio. The returned function
   * runs exactly once when that capture ends for any reason, after the last audio is taken in and
   * before the microphone is closed.
   */
  onCaptureLive?: () => CaptureLiveCleanup;
}

export interface DictationAudioSourceStopOptions {
  /** Drop any buffered or encoded audio instead of delivering it to `onPcmSegment`. */
  discard?: boolean;
}

export interface DictationAudioSourceController {
  start(): Promise<void>;
  stop(options?: DictationAudioSourceStopOptions): Promise<void>;
  destroy(): Promise<void>;
  getVolume(): number;
  isPaused(): boolean;
}
