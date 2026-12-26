export interface DictationAudioSourceConfig {
  onPcmSegment: (pcm16: Uint8Array) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
  onVolumeChange?: (volume: number) => void;
  onPausedChange?: (isPaused: boolean) => void;
}

export interface DictationAudioSourceStopOptions {
  /** Drop any buffered or encoded audio instead of delivering it to `onPcmSegment`. */
  discard?: boolean;
}

export interface DictationAudioSourceController {
  start: () => Promise<void>;
  stop: (options?: DictationAudioSourceStopOptions) => Promise<void>;
  destroy: () => Promise<void>;
  getVolume: () => number;
  isPaused: () => boolean;
}

export interface DictationAudioSource {
  start: () => Promise<void>;
  stop: (options?: DictationAudioSourceStopOptions) => Promise<void>;
  volume: number;
  isPaused: boolean;
}
