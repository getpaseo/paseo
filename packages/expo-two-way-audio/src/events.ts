import type { EventSubscription } from "expo-modules-core";
import ExpoTwoWayAudioModule from "./ExpoTwoWayAudioModule";
import type {
  AudioInputDevicesChangeEvent,
  AudioInputEventMap,
  AudioInputRouteChangeEvent,
} from "./input-devices";

export interface MicrophoneDataEvent {
  data: Uint8Array;
}

export interface VolumeLevelEvent {
  data: number;
}

export interface RecordingChangeEvent {
  data: boolean;
}

export interface AudioInterruptionEvent {
  data: string;
}

export interface ExpoTwoWayAudioEventMap extends AudioInputEventMap {
  onMicrophoneData: MicrophoneDataEvent;
  onInputVolumeLevelData: VolumeLevelEvent;
  onOutputVolumeLevelData: VolumeLevelEvent;
  onRecordingChange: RecordingChangeEvent;
  onAudioInterruption: AudioInterruptionEvent;
}

// These are useful for defining `useCallback` types inline
export type MicrophoneDataCallback = (event: MicrophoneDataEvent) => void;
export type VolumeLevelCallback = (event: VolumeLevelEvent) => void;
export type RecordingChangeCallback = (event: RecordingChangeEvent) => void;
export type AudioInterruptionCallback = (event: AudioInterruptionEvent) => void;
export type AudioInputDevicesChangeCallback = (event: AudioInputDevicesChangeEvent) => void;
export type AudioInputRouteChangeCallback = (event: AudioInputRouteChangeEvent) => void;

export function addExpoTwoWayAudioEventListener<K extends keyof ExpoTwoWayAudioEventMap>(
  eventName: K,
  handler: (ev: ExpoTwoWayAudioEventMap[K]) => void,
): EventSubscription {
  return ExpoTwoWayAudioModule.addListener(eventName, handler);
}
