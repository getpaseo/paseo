import type {
  AudioInputDevice,
  AudioInputDevicesChangeEvent,
  AudioInputRouteState,
} from "@getpaseo/expo-two-way-audio";
import type {
  DictationAudioInputController,
  DictationAudioInputFallback,
  DictationAudioInputSnapshot,
} from "./dictation-audio-input.types";

interface Subscription {
  remove(): void;
}

export interface NativeDictationAudioInputModule {
  isInputDeviceSelectionSupported(): boolean;
  getInputDevices(): AudioInputDevice[];
  getActiveInputDevice(): AudioInputDevice | null;
  switchDictationInput(inputDeviceId: string | null): Promise<AudioInputRouteState>;
  addExpoTwoWayAudioEventListener(
    eventName: "onAudioInputDevicesChange",
    handler: (ev: AudioInputDevicesChangeEvent) => void,
  ): Subscription;
  addExpoTwoWayAudioEventListener(
    eventName: "onAudioInputRouteChange",
    handler: (ev: AudioInputRouteState) => void,
  ): Subscription;
}

const UNSUPPORTED_SNAPSHOT: DictationAudioInputSnapshot = {
  isSupported: false,
  devices: [],
  activeDevice: null,
  switching: false,
  pendingDeviceId: null,
};

export function createUnsupportedDictationAudioInputController(): DictationAudioInputController {
  return {
    isSupported: false,
    getSnapshot: () => UNSUPPORTED_SNAPSHOT,
    subscribe: () => () => {},
    subscribeFallback: () => () => {},
    refresh() {},
    async selectDevice() {},
    getKnownDevice: () => null,
  };
}

export function createNativeDictationAudioInputController(
  native: NativeDictationAudioInputModule,
): DictationAudioInputController {
  if (!native.isInputDeviceSelectionSupported()) {
    return createUnsupportedDictationAudioInputController();
  }

  const listeners = new Set<() => void>();
  const fallbackListeners = new Set<(fallback: DictationAudioInputFallback) => void>();
  const knownDevicesById = new Map<string, AudioInputDevice>();

  let devicesSub: Subscription | null = null;
  let routeSub: Subscription | null = null;
  let switchSequence = 0;
  let lastRequestedDeviceId: string | null = null;

  let snapshot: DictationAudioInputSnapshot = {
    isSupported: true,
    devices: [],
    activeDevice: null,
    switching: false,
    pendingDeviceId: null,
  };

  function rememberDevices(list: readonly AudioInputDevice[]): void {
    for (const device of list) {
      knownDevicesById.set(device.id, device);
    }
  }

  function rememberDevice(device: AudioInputDevice | null): void {
    if (device) {
      knownDevicesById.set(device.id, device);
    }
  }

  function publish(next: DictationAudioInputSnapshot): void {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function emitFallback(fallback: DictationAudioInputFallback): void {
    for (const listener of fallbackListeners) {
      listener(fallback);
    }
  }

  function syncFromNative(): void {
    const devices = native.getInputDevices();
    const activeDevice = native.getActiveInputDevice();
    rememberDevices(devices);
    rememberDevice(activeDevice);
    publish({
      ...snapshot,
      devices,
      activeDevice,
    });
  }

  function attachNativeListeners(): void {
    if (devicesSub || routeSub) {
      return;
    }
    syncFromNative();
    devicesSub = native.addExpoTwoWayAudioEventListener("onAudioInputDevicesChange", (event) => {
      rememberDevices(event.devices);
      publish({
        ...snapshot,
        devices: event.devices,
      });
    });
    routeSub = native.addExpoTwoWayAudioEventListener("onAudioInputRouteChange", (event) => {
      rememberDevice(event.activeDevice);
      const targetId = snapshot.pendingDeviceId ?? lastRequestedDeviceId;
      const targetName = targetId ? (knownDevicesById.get(targetId)?.name ?? null) : null;
      publish({
        ...snapshot,
        activeDevice: event.activeDevice,
        switching: event.switching,
        pendingDeviceId: event.switching ? snapshot.pendingDeviceId : null,
      });
      if (event.fallbackReason === "disconnected" || event.fallbackReason === "connect_failed") {
        emitFallback({ reason: event.fallbackReason, deviceName: targetName });
      }
    });
  }

  function detachNativeListenersIfUnused(): void {
    if (listeners.size > 0 || fallbackListeners.size > 0) {
      return;
    }
    devicesSub?.remove();
    routeSub?.remove();
    devicesSub = null;
    routeSub = null;
  }

  return {
    isSupported: true,

    getSnapshot: () => snapshot,

    subscribe(listener) {
      attachNativeListeners();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        detachNativeListenersIfUnused();
      };
    },

    subscribeFallback(listener) {
      attachNativeListeners();
      fallbackListeners.add(listener);
      return () => {
        fallbackListeners.delete(listener);
        detachNativeListenersIfUnused();
      };
    },

    refresh() {
      syncFromNative();
    },

    async selectDevice(deviceId) {
      switchSequence += 1;
      const sequence = switchSequence;
      lastRequestedDeviceId = deviceId;

      const targetDevice = deviceId ? snapshot.devices.find((d) => d.id === deviceId) : null;
      const isBluetooth =
        targetDevice?.kind === "bluetooth" || Boolean(deviceId?.startsWith("android:bt:"));
      publish({
        ...snapshot,
        switching: isBluetooth,
        pendingDeviceId: deviceId,
      });

      const result = await native.switchDictationInput(deviceId);
      if (sequence !== switchSequence) {
        return;
      }
      rememberDevice(result.activeDevice);
      publish({
        ...snapshot,
        activeDevice: result.activeDevice,
        switching: result.switching,
        pendingDeviceId: null,
      });
    },

    getKnownDevice(deviceId) {
      return (
        snapshot.devices.find((device) => device.id === deviceId) ??
        knownDevicesById.get(deviceId) ??
        null
      );
    },
  };
}
