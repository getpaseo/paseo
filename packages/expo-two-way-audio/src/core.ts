import { type PermissionResponse } from "expo-modules-core";
import ExpoTwoWayAudioModule from "./ExpoTwoWayAudioModule";
import {
  type AudioInputDevice,
  type AudioInputDeviceKind,
  type AudioInputDevicesChangeEvent,
  type AudioInputRouteChangeEvent,
  type AudioInputRouteFallbackReason,
  type AudioInputRouteResult,
  getActiveInputDeviceOn,
  getInputDevicesOn,
  isInputDeviceSelectionSupportedOn,
  setDictationInputDeviceOn,
} from "./input-devices";
import { type StopRecordingOptions, stopRecordingOn } from "./stop-drain";

export type {
  AudioInputDevice,
  AudioInputDeviceKind,
  AudioInputDevicesChangeEvent,
  AudioInputRouteChangeEvent,
  AudioInputRouteFallbackReason,
  AudioInputRouteResult,
  StopRecordingOptions,
};

export async function initialize(): Promise<boolean> {
  return await ExpoTwoWayAudioModule.initialize();
}

export function playPCMData(audioData: Uint8Array): void {
  ExpoTwoWayAudioModule.playPCMData(audioData);
}

export function bypassVoiceProcessing(bypass: boolean): void {
  ExpoTwoWayAudioModule.bypassVoiceProcessing(bypass);
}

export function startRecording(): boolean {
  return ExpoTwoWayAudioModule.toggleRecording(true);
}

/**
 * Stop recording and drain any in-flight native microphone audio before resolving.
 * Aborting `options?.signal` cancels the drain wait and stops recording immediately.
 */
export function stopRecording(options?: StopRecordingOptions): Promise<void> {
  return stopRecordingOn(ExpoTwoWayAudioModule, options);
}

export function toggleRecording(val: boolean): boolean {
  return ExpoTwoWayAudioModule.toggleRecording(val);
}

/** Capture speech without treating another app's playback focus as a microphone failure. */
export function startDictation(): boolean {
  // COMPAT(dictationCapture): added after v0.11.2, remove after 2027-01-16 once
  // the native binary floor includes startDictation. Older OTA clients retain legacy capture.
  if (typeof ExpoTwoWayAudioModule.startDictation !== "function") {
    return ExpoTwoWayAudioModule.toggleRecording(true);
  }
  return ExpoTwoWayAudioModule.startDictation();
}

export function isInputDeviceSelectionSupported(): boolean {
  return isInputDeviceSelectionSupportedOn(ExpoTwoWayAudioModule);
}

export function getInputDevices(): AudioInputDevice[] {
  return getInputDevicesOn(ExpoTwoWayAudioModule);
}

export function getActiveInputDevice(): AudioInputDevice | null {
  return getActiveInputDeviceOn(ExpoTwoWayAudioModule);
}

export function setDictationInputDevice(deviceId: string | null): Promise<AudioInputRouteResult> {
  return setDictationInputDeviceOn(ExpoTwoWayAudioModule, deviceId);
}

export function isRecording(): boolean {
  return ExpoTwoWayAudioModule.isRecording();
}

/**
 * Hand the OS audio session / audio focus back once nothing is being captured or played,
 * so other apps' audio can resume. Safe to call when already released.
 */
export function releaseAudioSession(): void {
  // COMPAT(releaseAudioSession): added in v0.2.6. An OTA JS update can land on an older
  // binary whose native module lacks this function, so probe the native object rather than
  // this wrapper (which always exists). Drop the guard once the binary floor is >= v0.2.6.
  if (typeof ExpoTwoWayAudioModule.releaseAudioSession !== "function") {
    return;
  }
  ExpoTwoWayAudioModule.releaseAudioSession();
}

export function tearDown(): void {
  ExpoTwoWayAudioModule.tearDown();
}

export function restart(): void {
  ExpoTwoWayAudioModule.restart();
}

export async function getMicrophonePermissionsAsync(): Promise<PermissionResponse> {
  return ExpoTwoWayAudioModule.getMicrophonePermissionsAsync();
}

export async function requestMicrophonePermissionsAsync(): Promise<PermissionResponse> {
  return ExpoTwoWayAudioModule.requestMicrophonePermissionsAsync();
}

export function getMicrophoneModeIOS() {
  return ExpoTwoWayAudioModule.getMicrophoneModeIOS();
}

export function setMicrophoneModeIOS() {
  return ExpoTwoWayAudioModule.setMicrophoneModeIOS();
}

export function isPlaying(): boolean {
  return ExpoTwoWayAudioModule.isPlaying();
}

export function stopPlayback(): void {
  ExpoTwoWayAudioModule.stopPlayback();
}

export function pausePlayback(): void {
  ExpoTwoWayAudioModule.pausePlayback();
}

export function resumePlayback(): void {
  ExpoTwoWayAudioModule.resumePlayback();
}
