import { describe, expect, it, vi } from "vitest";
import type {
  AudioInputDevice,
  AudioInputDevicesChangeEvent,
  AudioInputRouteState,
} from "@getpaseo/expo-two-way-audio";
import { createDeferred } from "@/test-utils/deferred";
import {
  createNativeDictationAudioInputController,
  type NativeDictationAudioInputModule,
} from "./native-dictation-audio-input";
import type { DictationAudioInputFallback } from "./dictation-audio-input.types";

const PHONE: AudioInputDevice = {
  id: "android:builtin",
  name: "Phone microphone",
  kind: "builtin",
  isDefault: true,
};

const BUDS: AudioInputDevice = {
  id: "android:bt:pixel-buds-pro-2",
  name: "Pixel Buds Pro 2",
  kind: "bluetooth",
  isDefault: false,
};

const WIRED: AudioInputDevice = {
  id: "android:wired",
  name: "Wired headset",
  kind: "wired",
  isDefault: false,
};

function createFakeNativeInputModule(
  options: {
    supported?: boolean;
    devices?: AudioInputDevice[];
    activeDevice?: AudioInputDevice | null;
    onSwitch?: (deviceId: string | null) => Promise<AudioInputRouteState>;
  } = {},
) {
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
      };
      emitRoute(state);
      return state;
    },
    addExpoTwoWayAudioEventListener(eventName, listener) {
      if (eventName === "onAudioInputDevicesChange") {
        const fn = listener as (ev: AudioInputDevicesChangeEvent) => void;
        deviceListeners.add(fn);
        return { remove: () => deviceListeners.delete(fn) };
      }
      const fn = listener as (ev: AudioInputRouteState) => void;
      routeListeners.add(fn);
      return { remove: () => routeListeners.delete(fn) };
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

describe("createNativeDictationAudioInputController", () => {
  it("returns an unsupported no-op controller when native support is absent", async () => {
    const fake = createFakeNativeInputModule({ supported: false });
    const controller = createNativeDictationAudioInputController(fake.native);

    expect(controller.isSupported).toBe(false);
    expect(controller.getSnapshot()).toEqual({
      isSupported: false,
      devices: [],
      activeDevice: null,
      switching: false,
      pendingDeviceId: null,
    });
    const unsub = controller.subscribe(() => {});
    await controller.selectDevice(BUDS.id);
    unsub();
    expect(fake.listenerCount()).toBe(0);
    expect(fake.switchCalls).toEqual([]);
  });

  it("tracks connected devices, remembers disconnected devices by ID, and cleans up listeners", () => {
    const fake = createFakeNativeInputModule({ devices: [PHONE, BUDS], activeDevice: PHONE });
    const controller = createNativeDictationAudioInputController(fake.native);
    const changes = vi.fn();
    const unsub = controller.subscribe(changes);

    expect(controller.isSupported).toBe(true);
    expect(controller.getSnapshot().devices).toEqual([PHONE, BUDS]);
    expect(controller.getSnapshot().activeDevice).toEqual(PHONE);
    expect(fake.listenerCount()).toBe(2);

    // Headset disconnects: removed from live list, still remembered by ID for "Disconnected" row.
    fake.emitDevices([PHONE]);
    expect(controller.getSnapshot().devices).toEqual([PHONE]);
    expect(controller.getKnownDevice(BUDS.id)).toEqual(BUDS);
    expect(changes).toHaveBeenCalled();

    unsub();
    expect(fake.listenerCount()).toBe(0);
  });

  it("tracks pending Bluetooth switch state and ignores stale switch completions", async () => {
    const firstSwitch = createDeferred<AudioInputRouteState>();
    const secondSwitch = createDeferred<AudioInputRouteState>();
    let call = 0;

    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS, WIRED],
      activeDevice: PHONE,
      onSwitch: () => {
        call += 1;
        return call === 1 ? firstSwitch.promise : secondSwitch.promise;
      },
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const unsub = controller.subscribe(() => {});

    const switchToBuds = controller.selectDevice(BUDS.id);
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: PHONE,
      switching: true,
      pendingDeviceId: BUDS.id,
    });

    // User changes their mind and picks Wired headset before Buds finishes connecting.
    const switchToWired = controller.selectDevice(WIRED.id);
    expect(controller.getSnapshot()).toMatchObject({
      pendingDeviceId: WIRED.id,
    });

    // Stale Buds switch settles late — must NOT clobber Wired selection.
    firstSwitch.resolve({ activeDevice: PHONE, switching: false, fallbackReason: null });
    await switchToBuds;
    expect(controller.getSnapshot().pendingDeviceId).toBe(WIRED.id);

    secondSwitch.resolve({ activeDevice: WIRED, switching: false, fallbackReason: null });
    await switchToWired;
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: WIRED,
      switching: false,
      pendingDeviceId: null,
    });
    unsub();
  });

  it("emits exactly one fallback notification on disconnect and connect failure with remembered device name", async () => {
    const fake = createFakeNativeInputModule({ devices: [PHONE, BUDS], activeDevice: PHONE });
    const controller = createNativeDictationAudioInputController(fake.native);
    const fallbacks: DictationAudioInputFallback[] = [];
    const unsub = controller.subscribeFallback((fallback) => fallbacks.push(fallback));

    // Seed known devices so BUDS name is remembered.
    controller.refresh();
    const pending = controller.selectDevice(BUDS.id);
    fake.emitRoute({ activeDevice: PHONE, switching: false, fallbackReason: "connect_failed" });
    await pending;

    fake.emitRoute({ activeDevice: PHONE, switching: false, fallbackReason: "disconnected" });

    expect(fallbacks).toEqual([
      { reason: "connect_failed", deviceName: "Pixel Buds Pro 2" },
      { reason: "disconnected", deviceName: "Pixel Buds Pro 2" },
    ]);
    unsub();
  });
});
