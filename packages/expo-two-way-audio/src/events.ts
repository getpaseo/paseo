import type { EventSubscription } from "expo-modules-core";
import ExpoTwoWayAudioModule from "./ExpoTwoWayAudioModule";

export interface MicrophoneDataEvent {
  data: Uint8Array;
}

export interface VolumeLevelEvent {
  data: number;
}

export interface RecordingChangeEvent {
  data: boolean;
}

export interface RecordingDrainCompleteEvent {
  requestId: number;
}

export interface AudioInterruptionEvent {
  data: string;
}

export interface ExpoTwoWayAudioEventMap {
  onMicrophoneData: MicrophoneDataEvent;
  onInputVolumeLevelData: VolumeLevelEvent;
  onOutputVolumeLevelData: VolumeLevelEvent;
  onRecordingChange: RecordingChangeEvent;
  onRecordingDrainComplete: RecordingDrainCompleteEvent;
  onAudioInterruption: AudioInterruptionEvent;
}

// These are useful for defining `useCallback` types inline
export type MicrophoneDataCallback = (event: MicrophoneDataEvent) => void;
export type VolumeLevelCallback = (event: VolumeLevelEvent) => void;
export type RecordingChangeCallback = (event: RecordingChangeEvent) => void;
export type RecordingDrainCompleteCallback = (event: RecordingDrainCompleteEvent) => void;
export type AudioInterruptionCallback = (event: AudioInterruptionEvent) => void;

export function addExpoTwoWayAudioEventListener<K extends keyof ExpoTwoWayAudioEventMap>(
  eventName: K,
  handler: (ev: ExpoTwoWayAudioEventMap[K]) => void,
): EventSubscription {
  return ExpoTwoWayAudioModule.addListener(eventName, handler);
}
