export interface DictationAudioSourceConfig {
  onPcmSegment: (pcm16: Uint8Array) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
}

export interface DictationAudioSource {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  volume: number;
  isPaused: boolean;
}
