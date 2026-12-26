export interface DictationAudioSourceCallbacks {
  onPcmSegment: (pcm16: Uint8Array) => void;
  onVolumeChange?: (volume: number) => void;
  onPausedChange?: (isPaused: boolean) => void;
  onError?: (error: Error) => void;
  onInterruption?: () => void;
}

export interface DictationAudioSourceController {
  start(): Promise<void>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}
