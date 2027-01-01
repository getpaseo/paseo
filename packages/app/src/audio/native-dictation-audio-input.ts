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
  resolveInputDevice?(deviceId: string): AudioInputDevice;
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
    resolveDisconnectedDevice: (deviceId) => ({
      id: deviceId,
      name: "",
      kind: "builtin",
      isDefault: false,
    }),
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
  let inFlightSwitch: {
    sequence: number;
    deviceId: string | null;
    hasConfirmedActiveDevice: boolean;
    confirmedActiveDevice: AudioInputDevice | null;
  } | null = null;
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

  function rememberDevice(device: AudioInputDevice | null | undefined): void {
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

  function isSettledRouteForSwitch(
    event: AudioInputRouteState,
    targetDeviceId: string | null,
  ): boolean {
    if (event.switching) {
      return false;
    }
    return (
      event.targetDevice == null ||
      event.targetDevice.id === targetDeviceId ||
      event.activeDevice?.id === targetDeviceId
    );
  }

  function resolveFallbackDeviceName(event: AudioInputRouteState): string | null {
    const directName = event.targetDevice?.name.trim();
    if (directName) {
      return directName;
    }
    const targetId = event.targetDevice?.id ?? snapshot.pendingDeviceId ?? lastRequestedDeviceId;
    return (targetId ? knownDevicesById.get(targetId)?.name.trim() : "") || null;
  }

  function handleRouteChange(event: AudioInputRouteState): void {
    rememberDevice(event.activeDevice);
    rememberDevice(event.targetDevice);

    // While a user-initiated `selectDevice()` request is in flight, its promise completion is
    // the single owner of `switching` and `pendingDeviceId` so a delayed event from an earlier
    // superseded switch cannot prematurely clear a newer pending selection.
    if (inFlightSwitch === null) {
      publish({
        ...snapshot,
        activeDevice: event.activeDevice,
        switching: event.switching,
        pendingDeviceId: event.switching
          ? (event.targetDevice?.id ?? snapshot.pendingDeviceId)
          : null,
      });
    } else {
      if (isSettledRouteForSwitch(event, inFlightSwitch.deviceId)) {
        inFlightSwitch.hasConfirmedActiveDevice = true;
        inFlightSwitch.confirmedActiveDevice = event.activeDevice;
        publish({
          ...snapshot,
          activeDevice: event.activeDevice,
        });
      } else if (!inFlightSwitch.hasConfirmedActiveDevice) {
        publish({
          ...snapshot,
          activeDevice: event.activeDevice,
        });
      }
    }

    if (event.fallbackReason === "disconnected" || event.fallbackReason === "connect_failed") {
      emitFallback({
        reason: event.fallbackReason,
        deviceName: resolveFallbackDeviceName(event),
      });
    }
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
    routeSub = native.addExpoTwoWayAudioEventListener("onAudioInputRouteChange", handleRouteChange);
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
      const currentSwitch = {
        sequence,
        deviceId,
        hasConfirmedActiveDevice: false,
        confirmedActiveDevice: null as AudioInputDevice | null,
      };
      inFlightSwitch = currentSwitch;

      const targetDevice = deviceId
        ? (snapshot.devices.find((d) => d.id === deviceId) ?? knownDevicesById.get(deviceId))
        : null;
      const isBluetooth = targetDevice?.kind === "bluetooth";
      publish({
        ...snapshot,
        switching: isBluetooth,
        pendingDeviceId: deviceId,
      });

      let result: AudioInputRouteState;
      try {
        result = await native.switchDictationInput(deviceId);
      } catch {
        if (sequence === switchSequence) {
          inFlightSwitch = null;
          publish({
            ...snapshot,
            switching: false,
            pendingDeviceId: null,
          });
        }
        return;
      }
      if (sequence !== switchSequence) {
        return;
      }
      inFlightSwitch = null;
      rememberDevice(result.activeDevice);
      rememberDevice(result.targetDevice);
      // If a settled route event already confirmed the real routed device for this switch
      // while the promise was resolving, keep that confirmed device instead of regressing
      // to an earlier provisional promise snapshot or a delayed stale-recorder event.
      const resolvedActiveDevice = currentSwitch.hasConfirmedActiveDevice
        ? currentSwitch.confirmedActiveDevice
        : result.activeDevice;
      publish({
        ...snapshot,
        activeDevice: resolvedActiveDevice,
        switching: result.switching,
        pendingDeviceId: result.switching ? (result.targetDevice?.id ?? deviceId) : null,
      });
    },

    resolveDisconnectedDevice(deviceId) {
      return (
        snapshot.devices.find((device) => device.id === deviceId) ??
        knownDevicesById.get(deviceId) ??
        native.resolveInputDevice?.(deviceId) ?? {
          id: deviceId,
          name: "",
          kind: "builtin",
          isDefault: false,
        }
      );
    },
  };
}
