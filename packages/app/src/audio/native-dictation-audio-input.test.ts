import { describe, expect, it } from "vitest";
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
import type {
  DictationAudioInputFallback,
  DictationAudioInputSnapshot,
} from "./dictation-audio-input.types";

const PHONE: AudioInputDevice = {
  id: "android:builtin",
  name: "",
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
  name: "",
  kind: "wired",
  isDefault: false,
};

function createFakeNativeInputModule(
  options: {
    supported?: boolean;
    devices?: AudioInputDevice[];
    activeDevice?: AudioInputDevice | null;
    /** Devices the audio package can describe from their id alone. */
    resolvable?: AudioInputDevice[];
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

  it("tracks connected devices, resolves disconnected device metadata via native audio package, and cleans up listeners", () => {
    const nativeResolvedUsb: AudioInputDevice = {
      id: "android:usb:shure-mv7",
      name: "",
      kind: "usb",
      isDefault: false,
    };
    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS],
      activeDevice: PHONE,
      resolvable: [nativeResolvedUsb],
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const published: DictationAudioInputSnapshot[] = [];
    const unsub = controller.subscribe(() => published.push(controller.getSnapshot()));

    expect(controller.isSupported).toBe(true);
    expect(controller.getSnapshot().devices).toEqual([PHONE, BUDS]);
    expect(controller.getSnapshot().activeDevice).toEqual(PHONE);
    expect(fake.listenerCount()).toBe(2);

    // Headset disconnects: removed from live list, resolved from remembered metadata.
    fake.emitDevices([PHONE]);
    expect(published.at(-1)?.devices).toEqual([PHONE]);
    expect(controller.resolveDisconnectedDevice(BUDS.id)).toEqual(BUDS);
    // Unseen cold-start saved IDs delegate resolution to the audio package.
    expect(controller.resolveDisconnectedDevice("android:usb:shure-mv7")).toEqual(
      nativeResolvedUsb,
    );

    unsub();
    expect(fake.listenerCount()).toBe(0);
  });

  it("gives completion one owner so a delayed route event and promise from an earlier switch never clear a newer pending selection", async () => {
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

    // Stale Buds route event AND promise arrive late — neither may clear Wired's pending ID.
    fake.emitRoute({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    expect(controller.getSnapshot().pendingDeviceId).toBe(WIRED.id);

    firstSwitch.resolve({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    await switchToBuds;
    expect(controller.getSnapshot().pendingDeviceId).toBe(WIRED.id);

    // Second switch settles cleanly with both event and promise.
    const wiredResult: AudioInputRouteState = {
      activeDevice: WIRED,
      switching: false,
      fallbackReason: null,
      targetDevice: WIRED,
    };
    fake.emitRoute(wiredResult);
    secondSwitch.resolve(wiredResult);
    await switchToWired;
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: WIRED,
      switching: false,
      pendingDeviceId: null,
    });
    unsub();
  });

  it("tracks connecting row and reports named connect failure on cold relaunch without any selectDevice call", () => {
    const fake = createFakeNativeInputModule({ devices: [PHONE, BUDS], activeDevice: PHONE });
    const controller = createNativeDictationAudioInputController(fake.native);
    const fallbacks: DictationAudioInputFallback[] = [];
    const unsub = controller.subscribe(() => {});
    const unsubFallback = controller.subscribeFallback((fallback) => fallbacks.push(fallback));

    // Native starts connecting the saved headset directly on startDictation(BUDS.id).
    fake.emitRoute({
      activeDevice: PHONE,
      switching: true,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: PHONE,
      switching: true,
      pendingDeviceId: BUDS.id,
    });

    // Connection times out -> clears pending row and emits named connect_failed fallback.
    fake.emitRoute({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: "connect_failed",
      targetDevice: BUDS,
    });
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: PHONE,
      switching: false,
      pendingDeviceId: null,
    });
    expect(fallbacks).toEqual([{ reason: "connect_failed", deviceName: "Pixel Buds Pro 2" }]);

    unsub();
    unsubFallback();
  });

  it("keeps a newer settled route confirmation instead of regressing when switchDictationInput resolves with an earlier provisional device", async () => {
    const switchDeferred = createDeferred<AudioInputRouteState>();
    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS],
      activeDevice: PHONE,
      onSwitch: () => switchDeferred.promise,
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const unsub = controller.subscribe(() => {});

    const pending = controller.selectDevice(BUDS.id);

    // Native first reports switching=true on PHONE, then OnRoutingChangedListener confirms BUDS
    // before the promise continuation runs with the earlier provisional PHONE state.
    fake.emitRoute({
      activeDevice: PHONE,
      switching: true,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    fake.emitRoute({
      activeDevice: BUDS,
      switching: false,
      fallbackReason: null,
      targetDevice: null,
    });
    switchDeferred.resolve({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    await pending;

    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: BUDS,
      switching: false,
      pendingDeviceId: null,
    });
    unsub();
  });

  it("clears switching state and restores route event handling if switchDictationInput rejects", async () => {
    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS],
      activeDevice: PHONE,
      onSwitch: () => Promise.reject(new Error("Engine torn down")),
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const unsub = controller.subscribe(() => {});

    await controller.selectDevice(BUDS.id);
    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: PHONE,
      switching: false,
      pendingDeviceId: null,
    });

    // Subsequent native route updates must still flow through after a rejection.
    fake.emitRoute({
      activeDevice: BUDS,
      switching: false,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    expect(controller.getSnapshot().activeDevice).toEqual(BUDS);
    unsub();
  });

  it("does not let a delayed event from an earlier target overwrite a confirmed active device", async () => {
    const wiredDeferred = createDeferred<AudioInputRouteState>();
    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS, WIRED],
      activeDevice: PHONE,
      onSwitch: () => wiredDeferred.promise,
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const unsub = controller.subscribe(() => {});

    const pending = controller.selectDevice(WIRED.id);
    fake.emitRoute({
      activeDevice: WIRED,
      switching: false,
      fallbackReason: null,
      targetDevice: WIRED,
    });
    // Stale callback from an earlier Buds attempt arrives before Wired's promise resumes.
    fake.emitRoute({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: null,
      targetDevice: BUDS,
    });
    wiredDeferred.resolve({
      activeDevice: WIRED,
      switching: false,
      fallbackReason: null,
      targetDevice: WIRED,
    });
    await pending;

    expect(controller.getSnapshot()).toMatchObject({
      activeDevice: WIRED,
      switching: false,
      pendingDeviceId: null,
    });
    unsub();
  });

  it("emits disconnect fallback with remembered device name when event targetDevice is absent", async () => {
    const fake = createFakeNativeInputModule({ devices: [PHONE, BUDS], activeDevice: PHONE });
    const controller = createNativeDictationAudioInputController(fake.native);
    const fallbacks: DictationAudioInputFallback[] = [];
    const unsub = controller.subscribe(() => {});
    const unsubFallback = controller.subscribeFallback((fallback) => fallbacks.push(fallback));

    // User selects Buds, then Buds disappears from the live device list before the
    // disconnect event fires without a targetDevice payload.
    await controller.selectDevice(BUDS.id);
    fake.emitDevices([PHONE]);
    fake.emitRoute({
      activeDevice: PHONE,
      switching: false,
      fallbackReason: "disconnected",
      targetDevice: null,
    });

    expect(fallbacks).toEqual([{ reason: "disconnected", deviceName: "Pixel Buds Pro 2" }]);
    unsub();
    unsubFallback();
  });
});
