import type { EventSubscription } from "expo-modules-core";

export type AudioInputDeviceKind = "builtin" | "bluetooth" | "wired" | "usb";

export interface AudioInputDevice {
  id: string;
  name: string;
  kind: AudioInputDeviceKind;
  isDefault: boolean;
}

export type AudioInputFallbackReason = "disconnected" | "connect_failed";

export interface AudioInputDevicesChangeEvent {
  devices: AudioInputDevice[];
}

export interface AudioInputRouteState {
  activeDevice: AudioInputDevice | null;
  switching: boolean;
  fallbackReason: AudioInputFallbackReason | null;
  targetDevice?: AudioInputDevice | null;
}

export interface AudioInputNativeModule {
  toggleRecording(val: boolean): boolean;
  startDictation?(inputDeviceId?: string | null): boolean;
  getInputDevices?(): AudioInputDevice[];
  getActiveInputDevice?(): AudioInputDevice | null;
  resolveInputDevice?(deviceId: string): AudioInputDevice;
  switchDictationInput?(inputDeviceId: string | null): Promise<AudioInputRouteState>;
  addListener(eventName: string, listener: (ev: never) => void): EventSubscription;
}

type InputDeviceSelectionModule = AudioInputNativeModule &
  Required<
    Pick<
      AudioInputNativeModule,
      "getInputDevices" | "getActiveInputDevice" | "switchDictationInput"
    >
  >;

const UNSUPPORTED_ROUTE_STATE: AudioInputRouteState = {
  activeDevice: null,
  switching: false,
  fallbackReason: null,
  targetDevice: null,
};

const NOOP_SUBSCRIPTION: EventSubscription = {
  remove() {},
};

/**
 * Runtime feature check so OTA JS updates running on iOS or older Android binaries
 * degrade cleanly without throwing on missing native methods or arity mismatches.
 */
export function isInputDeviceSelectionSupportedOn(
  nativeModule: AudioInputNativeModule,
): nativeModule is InputDeviceSelectionModule {
  // COMPAT(dictationInputDeviceChooser): added after v0.23.3, remove after 2027-07-01 once
  // Android binaries include input device selection (iOS remains capability-gated via this check).
  return (
    typeof nativeModule.getInputDevices === "function" &&
    typeof nativeModule.getActiveInputDevice === "function" &&
    typeof nativeModule.switchDictationInput === "function"
  );
}

export function getInputDevicesOn(nativeModule: AudioInputNativeModule): AudioInputDevice[] {
  if (!isInputDeviceSelectionSupportedOn(nativeModule)) {
    return [];
  }
  return nativeModule.getInputDevices();
}

export function getActiveInputDeviceOn(
  nativeModule: AudioInputNativeModule,
): AudioInputDevice | null {
  if (!isInputDeviceSelectionSupportedOn(nativeModule)) {
    return null;
  }
  return nativeModule.getActiveInputDevice();
}

export function resolveInputDeviceOn(
  nativeModule: AudioInputNativeModule,
  deviceId: string,
): AudioInputDevice {
  if (typeof nativeModule.resolveInputDevice === "function") {
    return nativeModule.resolveInputDevice(deviceId);
  }
  return {
    id: deviceId,
    name: "",
    kind: "builtin",
    isDefault: false,
  };
}

export function startDictationOn(
  nativeModule: AudioInputNativeModule,
  inputDeviceId?: string | null,
): boolean {
  // COMPAT(dictationCapture): added after v0.11.2, remove after 2027-01-16 once
  // the native binary floor includes startDictation. Older OTA clients retain legacy capture.
  if (typeof nativeModule.startDictation !== "function") {
    return nativeModule.toggleRecording(true);
  }
  // COMPAT(dictationInputDeviceChooser): older Android binaries and iOS expose a 0-arg
  // startDictation() function; Expo Modules rejects extra arguments with an arity error.
  if (!isInputDeviceSelectionSupportedOn(nativeModule)) {
    return nativeModule.startDictation();
  }
  return nativeModule.startDictation(inputDeviceId ?? null);
}

export function switchDictationInputOn(
  nativeModule: AudioInputNativeModule,
  inputDeviceId: string | null,
): Promise<AudioInputRouteState> {
  if (!isInputDeviceSelectionSupportedOn(nativeModule)) {
    return Promise.resolve(UNSUPPORTED_ROUTE_STATE);
  }
  return nativeModule.switchDictationInput(inputDeviceId);
}

export function addExpoTwoWayAudioEventListenerOn<
  TEventMap extends object,
  K extends keyof TEventMap & string,
>(
  nativeModule: AudioInputNativeModule,
  { eventName, handler }: { eventName: K; handler: (ev: TEventMap[K]) => void },
): EventSubscription {
  if (
    (eventName === "onAudioInputDevicesChange" || eventName === "onAudioInputRouteChange") &&
    !isInputDeviceSelectionSupportedOn(nativeModule)
  ) {
    return NOOP_SUBSCRIPTION;
  }
  return nativeModule.addListener(eventName, handler as (ev: never) => void);
}
