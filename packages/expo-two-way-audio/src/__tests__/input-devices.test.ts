import { describe, expect, it } from "vitest";
import {
  addAudioInputEventListenerOn,
  type AudioInputDevice,
  type AudioInputDevicesChangeEvent,
  type AudioInputEventMap,
  type AudioInputRouteChangeEvent,
  type DictationInputDevicesNativeModule,
  getActiveInputDeviceOn,
  getInputDevicesOn,
  isInputDeviceSelectionSupportedOn,
  setDictationInputDeviceOn,
} from "../input-devices";

const BUILTIN: AudioInputDevice = {
  id: "android:builtin",
  label: "Phone microphone",
  kind: "builtin",
};

const AIRPODS: AudioInputDevice = {
  id: "android:bt:name:airpods%20pro",
  label: "AirPods Pro",
  kind: "bluetooth",
};

describe("expo-two-way-audio input-devices OTA feature detection", () => {
  it("reports unsupported and returns safe defaults on older OTA binaries or platforms without native methods", async () => {
    const legacyModule: DictationInputDevicesNativeModule = {};

    expect(isInputDeviceSelectionSupportedOn(legacyModule)).toBe(false);
    expect(getInputDevicesOn(legacyModule)).toEqual([]);
    expect(getActiveInputDeviceOn(legacyModule)).toBeNull();
    await expect(setDictationInputDeviceOn(legacyModule, BUILTIN.id)).resolves.toEqual({
      activeDevice: null,
      preferredDeviceId: BUILTIN.id,
    });
    await expect(setDictationInputDeviceOn(legacyModule, "   ")).resolves.toEqual({
      activeDevice: null,
      preferredDeviceId: null,
    });
  });

  it("reports unsupported when only a subset of native input methods exist", () => {
    const partialModule: DictationInputDevicesNativeModule = {
      getInputDevices: () => [BUILTIN],
      setDictationInputDevice: async (deviceId) => ({
        activeDevice: null,
        preferredDeviceId: deviceId,
      }),
    };

    expect(isInputDeviceSelectionSupportedOn(partialModule)).toBe(false);
  });

  it("delegates to native methods and preserves fallbackReason when input selection is supported", async () => {
    const calls: (string | null)[] = [];
    const nativeModule: DictationInputDevicesNativeModule = {
      getInputDevices: () => [BUILTIN, AIRPODS],
      getActiveInputDevice: () => AIRPODS,
      setDictationInputDevice: async (deviceId) => {
        calls.push(deviceId);
        if (deviceId === AIRPODS.id) {
          return {
            activeDevice: BUILTIN,
            preferredDeviceId: AIRPODS.id,
            fallbackReason: "timeout",
          };
        }
        return { activeDevice: BUILTIN, preferredDeviceId: deviceId };
      },
    };

    expect(isInputDeviceSelectionSupportedOn(nativeModule)).toBe(true);
    expect(getInputDevicesOn(nativeModule)).toEqual([BUILTIN, AIRPODS]);
    expect(getActiveInputDeviceOn(nativeModule)).toEqual(AIRPODS);

    await expect(setDictationInputDeviceOn(nativeModule, AIRPODS.id)).resolves.toEqual({
      activeDevice: BUILTIN,
      preferredDeviceId: AIRPODS.id,
      fallbackReason: "timeout",
    });
    await expect(setDictationInputDeviceOn(nativeModule, null)).resolves.toEqual({
      activeDevice: BUILTIN,
      preferredDeviceId: null,
    });
    expect(calls).toEqual([AIRPODS.id, null]);
  });

  it("wires onAudioInputDevicesChange and onAudioInputRouteChange listeners and removes them cleanly", () => {
    const handlers = new Map<keyof AudioInputEventMap, Set<(ev: unknown) => void>>();
    const fakeModule: DictationInputDevicesNativeModule = {
      addListener(eventName, handler) {
        let set = handlers.get(eventName);
        if (!set) {
          set = new Set();
          handlers.set(eventName, set);
        }
        const wrapped = handler as (ev: unknown) => void;
        set.add(wrapped);
        return {
          remove() {
            set?.delete(wrapped);
          },
        };
      },
    };

    const deviceEvents: AudioInputDevicesChangeEvent[] = [];
    const routeEvents: AudioInputRouteChangeEvent[] = [];

    const devicesSub = addAudioInputEventListenerOn(fakeModule, "onAudioInputDevicesChange", (ev) =>
      deviceEvents.push(ev),
    );
    const routeSub = addAudioInputEventListenerOn(fakeModule, "onAudioInputRouteChange", (ev) =>
      routeEvents.push(ev),
    );

    for (const fn of handlers.get("onAudioInputDevicesChange") ?? []) {
      fn({ devices: [BUILTIN, AIRPODS] });
    }
    for (const fn of handlers.get("onAudioInputRouteChange") ?? []) {
      fn({
        activeDevice: BUILTIN,
        preferredDeviceId: AIRPODS.id,
        switching: false,
        fallbackReason: "disconnected",
      });
    }

    expect(deviceEvents).toEqual([{ devices: [BUILTIN, AIRPODS] }]);
    expect(routeEvents).toEqual([
      {
        activeDevice: BUILTIN,
        preferredDeviceId: AIRPODS.id,
        switching: false,
        fallbackReason: "disconnected",
      },
    ]);

    devicesSub.remove();
    routeSub.remove();
    expect(handlers.get("onAudioInputDevicesChange")?.size).toBe(0);
    expect(handlers.get("onAudioInputRouteChange")?.size).toBe(0);

    // Unsupported native stub without addListener returns a no-op subscription without throwing.
    const noopSub = addAudioInputEventListenerOn({}, "onAudioInputRouteChange", () => {});
    expect(() => noopSub.remove()).not.toThrow();
  });
});
