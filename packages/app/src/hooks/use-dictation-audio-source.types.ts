export interface DictationAudioSourceConfig {
  onPcmSegment: (pcm16Base64: string) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
}

export interface DictationAudioSourceStopOptions {
  /** Drop any buffered or encoded audio instead of delivering it to `onPcmSegment`. */
  discard?: boolean;
}

export interface DictationAudioSource {
  start: () => Promise<void>;
  stop: (options?: DictationAudioSourceStopOptions) => Promise<void>;
  volume: number;
  isPaused: boolean;
}
