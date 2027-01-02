import type {
  AudioInputDevice,
  AudioInputDeviceKind,
  AudioInputFallbackReason,
} from "@getpaseo/expo-two-way-audio";

export type DictationAudioInputKind = AudioInputDeviceKind;
export type DictationAudioInputDevice = AudioInputDevice;

export interface DictationAudioInputFallback {
  readonly reason: AudioInputFallbackReason;
  readonly deviceName: string | null;
}

export interface DictationAudioInputSnapshot {
  readonly isSupported: boolean;
  readonly devices: readonly DictationAudioInputDevice[];
  readonly activeDevice: DictationAudioInputDevice | null;
  readonly switching: boolean;
  readonly pendingDeviceId: string | null;
}

export interface DictationAudioInputController {
  readonly isSupported: boolean;
  getSnapshot(): DictationAudioInputSnapshot;
  subscribe(listener: () => void): () => void;
  subscribeFallback(listener: (fallback: DictationAudioInputFallback) => void): () => void;
  refresh(): void;
  selectDevice(deviceId: string | null): Promise<void>;
  /** Resolves display metadata for a saved device ID that is not in the live device list. */
  resolveDisconnectedDevice(deviceId: string): DictationAudioInputDevice;
}
