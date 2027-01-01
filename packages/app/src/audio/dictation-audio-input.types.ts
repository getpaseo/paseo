import type { AudioInputDevice, AudioInputDeviceKind } from "@getpaseo/expo-two-way-audio";

export type DictationAudioInputKind = AudioInputDeviceKind;
export type DictationAudioInputDevice = AudioInputDevice;

export type DictationAudioInputFallback =
  | { readonly reason: "disconnected"; readonly deviceName: string | null }
  | { readonly reason: "connect_failed"; readonly deviceName: string | null };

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
  getKnownDevice(deviceId: string): DictationAudioInputDevice | null;
}
