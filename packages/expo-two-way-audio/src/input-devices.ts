import type { EventSubscription } from "expo-modules-core";

export type AudioInputDeviceKind = "builtin" | "bluetooth" | "wired" | "usb" | "other";

export interface AudioInputDevice {
  /** Stable key across reconnects/reboots (never ephemeral Android AudioDeviceInfo.id). */
  readonly id: string;
  /** Ready-to-render device label (e.g. "Phone microphone", "AirPods Pro"). */
  readonly label: string;
  readonly kind: AudioInputDeviceKind;
}

export type AudioInputRouteFallbackReason = "disconnected" | "unavailable" | "timeout";

export interface AudioInputRouteResult {
  readonly activeDevice: AudioInputDevice | null;
  readonly preferredDeviceId: string | null;
  readonly fallbackReason?: AudioInputRouteFallbackReason;
}

export interface AudioInputDevicesChangeEvent {
  readonly devices: AudioInputDevice[];
}

export interface AudioInputRouteChangeEvent {
  readonly activeDevice: AudioInputDevice | null;
  readonly preferredDeviceId: string | null;
  readonly switching: boolean;
  readonly fallbackReason?: AudioInputRouteFallbackReason;
}

export interface AudioInputEventMap {
  onAudioInputDevicesChange: AudioInputDevicesChangeEvent;
  onAudioInputRouteChange: AudioInputRouteChangeEvent;
}

export interface DictationInputDevicesNativeModule {
  getInputDevices?: () => AudioInputDevice[];
  getActiveInputDevice?: () => AudioInputDevice | null;
  setDictationInputDevice?: (deviceId: string | null) => Promise<AudioInputRouteResult>;
  addListener?: <K extends keyof AudioInputEventMap>(
    eventName: K,
    handler: (ev: AudioInputEventMap[K]) => void,
  ) => EventSubscription;
}

function normalizePreferredDeviceId(deviceId: string | null): string | null {
  if (deviceId === null) {
    return null;
  }
  return deviceId.trim().length > 0 ? deviceId : null;
}

/**
 * Runtime feature detection for OTA JS compatibility with older native binaries and platforms
 * that do not yet expose native dictation input selection (e.g. iOS in Part 1).
 */
export function isInputDeviceSelectionSupportedOn(
  nativeModule: DictationInputDevicesNativeModule,
): boolean {
  // COMPAT(dictationInputDevice): added after v0.23.3 (2027-01-01); remove after 2027-07-01
  // once the native binary floor and all native platforms expose input device selection.
  return (
    typeof nativeModule.getInputDevices === "function" &&
    typeof nativeModule.getActiveInputDevice === "function" &&
    typeof nativeModule.setDictationInputDevice === "function"
  );
}

export function getInputDevicesOn(
  nativeModule: DictationInputDevicesNativeModule,
): AudioInputDevice[] {
  // COMPAT(dictationInputDevice): added after v0.23.3 (2027-01-01); older OTA binaries and
  // unsupported platforms omit getInputDevices and return an empty list.
  if (typeof nativeModule.getInputDevices !== "function") {
    return [];
  }
  return nativeModule.getInputDevices();
}

export function getActiveInputDeviceOn(
  nativeModule: DictationInputDevicesNativeModule,
): AudioInputDevice | null {
  // COMPAT(dictationInputDevice): added after v0.23.3 (2027-01-01); older OTA binaries and
  // unsupported platforms omit getActiveInputDevice and return null.
  if (typeof nativeModule.getActiveInputDevice !== "function") {
    return null;
  }
  return nativeModule.getActiveInputDevice() ?? null;
}

export async function setDictationInputDeviceOn(
  nativeModule: DictationInputDevicesNativeModule,
  deviceId: string | null,
): Promise<AudioInputRouteResult> {
  const normalizedId = normalizePreferredDeviceId(deviceId);
  // COMPAT(dictationInputDevice): added after v0.23.3 (2027-01-01); older OTA binaries and
  // unsupported platforms omit setDictationInputDevice and resolve as a no-op.
  if (typeof nativeModule.setDictationInputDevice !== "function") {
    return { activeDevice: null, preferredDeviceId: normalizedId };
  }
  return await nativeModule.setDictationInputDevice(normalizedId);
}

export function addAudioInputEventListenerOn<K extends keyof AudioInputEventMap>(
  nativeModule: DictationInputDevicesNativeModule,
  eventName: K,
  handler: (ev: AudioInputEventMap[K]) => void,
): EventSubscription {
  // COMPAT(dictationInputDevice): added after v0.23.3 (2027-01-01); return a no-op subscription
  // if an unsupported native stub omits addListener.
  if (typeof nativeModule.addListener !== "function") {
    return { remove() {} };
  }
  return nativeModule.addListener(eventName, handler);
}
