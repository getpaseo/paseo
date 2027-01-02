import { describe, expect, it } from "vitest";
import {
  addExpoTwoWayAudioEventListenerOn,
  getActiveInputDeviceOn,
  getInputDevicesOn,
  isInputDeviceSelectionSupportedOn,
  resolveInputDeviceOn,
  startDictationOn,
  switchDictationInputOn,
  type AudioInputDevice,
  type AudioInputNativeModule,
} from "../input-devices";
import type { ExpoTwoWayAudioEventMap } from "../events";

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

/** A native module as each generation of the app binary exposes it, recording what JS calls. */
function createFakeNativeModule(generation: "legacy" | "dictation" | "input-selection") {
  // Raw arguments, because Expo also rejects an extra `undefined`.
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const listeners = new Map<string, (ev: unknown) => void>();
  const nativeModule: AudioInputNativeModule = {
    toggleRecording(...args) {
      calls.push({ name: "toggleRecording", args });
      return true;
    },
    addListener(eventName: string, listener: (ev: unknown) => void) {
      listeners.set(eventName, listener);
      return {
        remove: () => {
          listeners.delete(eventName);
        },
      };
    },
  };
  if (generation !== "legacy") {
    nativeModule.startDictation = (...args) => {
      calls.push({ name: "startDictation", args });
      return true;
    };
  }
  if (generation === "input-selection") {
    nativeModule.getInputDevices = () => [PHONE, BUDS];
    nativeModule.getActiveInputDevice = () => PHONE;
    nativeModule.resolveInputDevice = (id) => ({
      id,
      name: "",
      kind: "bluetooth",
      isDefault: false,
    });
    nativeModule.switchDictationInput = async (...args) => {
      calls.push({ name: "switchDictationInput", args });
      return { activeDevice: BUDS, switching: false, fallbackReason: null };
    };
  }
  return {
    nativeModule,
    calls,
    listenerCount: () => listeners.size,
    emit: (eventName: string, event: unknown) => listeners.get(eventName)?.(event),
  };
}

describe("OTA-safe dictation input device bindings", () => {
  it("reports unsupported and safely falls back on older binaries / iOS", async () => {
    const { nativeModule, calls, listenerCount } = createFakeNativeModule("dictation");

    expect(isInputDeviceSelectionSupportedOn(nativeModule)).toBe(false);
    expect(getInputDevicesOn(nativeModule)).toEqual([]);
    expect(getActiveInputDeviceOn(nativeModule)).toBeNull();
    expect(resolveInputDeviceOn(nativeModule, BUDS.id)).toEqual({
      id: BUDS.id,
      name: "",
      kind: "builtin",
      isDefault: false,
    });
    await expect(switchDictationInputOn(nativeModule, BUDS.id)).resolves.toEqual({
      activeDevice: null,
      switching: false,
      fallbackReason: null,
      targetDevice: null,
    });

    // Critical: older 0-arg native startDictation() must be called with 0 arguments.
    expect(startDictationOn(nativeModule, BUDS.id)).toBe(true);
    expect(calls).toStrictEqual([{ name: "startDictation", args: [] }]);

    // Listener registration is a safe no-op when unsupported.
    const sub = addExpoTwoWayAudioEventListenerOn<
      ExpoTwoWayAudioEventMap,
      "onAudioInputDevicesChange"
    >(nativeModule, { eventName: "onAudioInputDevicesChange", handler: () => {} });
    expect(listenerCount()).toBe(0);
    sub.remove();
  });

  it("falls back to toggleRecording(true) when startDictation is absent", () => {
    const { nativeModule, calls } = createFakeNativeModule("legacy");

    expect(startDictationOn(nativeModule, BUDS.id)).toBe(true);
    expect(calls).toStrictEqual([{ name: "toggleRecording", args: [true] }]);
  });

  it("forwards device queries, startDictation(deviceId), switchDictationInput, and events when supported", async () => {
    const { nativeModule, calls, listenerCount, emit } = createFakeNativeModule("input-selection");

    expect(isInputDeviceSelectionSupportedOn(nativeModule)).toBe(true);
    expect(getInputDevicesOn(nativeModule)).toEqual([PHONE, BUDS]);
    expect(getActiveInputDeviceOn(nativeModule)).toEqual(PHONE);
    expect(resolveInputDeviceOn(nativeModule, BUDS.id)).toEqual({
      id: BUDS.id,
      name: "",
      kind: "bluetooth",
      isDefault: false,
    });

    expect(startDictationOn(nativeModule, BUDS.id)).toBe(true);
    expect(startDictationOn(nativeModule)).toBe(true);
    await expect(switchDictationInputOn(nativeModule, BUDS.id)).resolves.toEqual({
      activeDevice: BUDS,
      switching: false,
      fallbackReason: null,
    });
    expect(calls).toStrictEqual([
      { name: "startDictation", args: [BUDS.id] },
      { name: "startDictation", args: [null] },
      { name: "switchDictationInput", args: [BUDS.id] },
    ]);

    const seenDevices: AudioInputDevice[][] = [];
    const sub = addExpoTwoWayAudioEventListenerOn<
      ExpoTwoWayAudioEventMap,
      "onAudioInputDevicesChange"
    >(nativeModule, {
      eventName: "onAudioInputDevicesChange",
      handler: (ev) => {
        seenDevices.push(ev.devices);
      },
    });
    emit("onAudioInputDevicesChange", { devices: [PHONE, BUDS] });
    expect(seenDevices).toEqual([[PHONE, BUDS]]);
    sub.remove();
    expect(listenerCount()).toBe(0);
  });
});
