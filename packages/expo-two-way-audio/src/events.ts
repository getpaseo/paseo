import type { EventSubscription } from "expo-modules-core";
import ExpoTwoWayAudioModule from "./ExpoTwoWayAudioModule";
import {
  type AudioInputDevicesChangeEvent,
  type AudioInputRouteState,
  addExpoTwoWayAudioEventListenerOn,
} from "./input-devices";

export type { AudioInputDevicesChangeEvent };
export type AudioInputRouteChangeEvent = AudioInputRouteState;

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

export interface ExpoTwoWayAudioEventMap {
  onMicrophoneData: MicrophoneDataEvent;
  onInputVolumeLevelData: VolumeLevelEvent;
  onOutputVolumeLevelData: VolumeLevelEvent;
  onRecordingChange: RecordingChangeEvent;
  onAudioInterruption: AudioInterruptionEvent;
  onAudioInputDevicesChange: AudioInputDevicesChangeEvent;
  onAudioInputRouteChange: AudioInputRouteChangeEvent;
}

// These are useful for defining `useCallback` types inline
export type MicrophoneDataCallback = (event: MicrophoneDataEvent) => void;
export type VolumeLevelCallback = (event: VolumeLevelEvent) => void;
export type RecordingChangeCallback = (event: RecordingChangeEvent) => void;
export type AudioInterruptionCallback = (event: AudioInterruptionEvent) => void;

export function addExpoTwoWayAudioEventListener<K extends keyof ExpoTwoWayAudioEventMap>(
  eventName: K,
  handler: (ev: ExpoTwoWayAudioEventMap[K]) => void,
): EventSubscription {
  return addExpoTwoWayAudioEventListenerOn<ExpoTwoWayAudioEventMap, K>(
    ExpoTwoWayAudioModule,
    eventName,
    handler,
  );
}
