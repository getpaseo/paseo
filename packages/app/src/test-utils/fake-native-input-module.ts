import type {
  AudioInputDevice,
  AudioInputDevicesChangeEvent,
  AudioInputRouteState,
} from "@getpaseo/expo-two-way-audio";
import type { NativeDictationAudioInputModule } from "@/audio/native-dictation-audio-input";

export const PHONE: AudioInputDevice = {
  id: "android:builtin",
  name: "",
  kind: "builtin",
  isDefault: true,
};

export const BUDS: AudioInputDevice = {
  id: "android:bt:pixel-buds-pro-2",
  name: "Pixel Buds Pro 2",
  kind: "bluetooth",
  isDefault: false,
};

interface FakeNativeInputModuleOptions {
  supported?: boolean;
  devices?: AudioInputDevice[];
  activeDevice?: AudioInputDevice | null;
  /** Devices the audio package can describe from their id alone. */
  resolvable?: AudioInputDevice[];
  onSwitch?: (deviceId: string | null) => Promise<AudioInputRouteState>;
}

type AddListenerArgs =
  | [eventName: "onAudioInputDevicesChange", listener: (ev: AudioInputDevicesChangeEvent) => void]
  | [eventName: "onAudioInputRouteChange", listener: (ev: AudioInputRouteState) => void];

export function createFakeNativeInputModule(options: FakeNativeInputModuleOptions = {}) {
  const supported = options.supported ?? true;
  let devices = options.devices ?? [PHONE];
  let activeDevice: AudioInputDevice | null = options.activeDevice ?? PHONE;
  const deviceListeners = new Set<(ev: AudioInputDevicesChangeEvent) => void>();
  const routeListeners = new Set<(ev: AudioInputRouteState) => void>();
  const switchCalls: Array<string | null> = [];

  const emitDevices = (next: AudioInputDevice[]) => {
    devices = next;
    for (const listener of deviceListeners) {
      listener({ devices: next });
    }
  };

  const emitRoute = (route: AudioInputRouteState) => {
    activeDevice = route.activeDevice;
    for (const listener of routeListeners) {
      listener(route);
    }
  };

  const native: NativeDictationAudioInputModule = {
    isInputDeviceSelectionSupported: () => supported,
    getInputDevices: () => devices,
    getActiveInputDevice: () => activeDevice,
    resolveInputDevice: (id) =>
      options.resolvable?.find((device) => device.id === id) ?? {
        id,
        name: "",
        kind: "builtin",
        isDefault: false,
      },
    async switchDictationInput(deviceId: string | null) {
      switchCalls.push(deviceId);
      if (options.onSwitch) {
        return options.onSwitch(deviceId);
      }
      const next =
        deviceId === null
          ? (devices.find((d) => d.isDefault) ?? PHONE)
          : (devices.find((d) => d.id === deviceId) ?? PHONE);
      const state: AudioInputRouteState = {
        activeDevice: next,
        switching: false,
        fallbackReason: null,
        targetDevice: next,
      };
      emitRoute(state);
      return state;
    },
    addExpoTwoWayAudioEventListener(...[eventName, listener]: AddListenerArgs) {
      if (eventName === "onAudioInputDevicesChange") {
        deviceListeners.add(listener);
        return { remove: () => deviceListeners.delete(listener) };
      }
      routeListeners.add(listener);
      return { remove: () => routeListeners.delete(listener) };
    },
  };

  return {
    native,
    switchCalls,
    emitDevices,
    emitRoute,
    listenerCount: () => deviceListeners.size + routeListeners.size,
  };
}
