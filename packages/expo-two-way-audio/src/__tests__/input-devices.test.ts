import { describe, expect, it, vi } from "vitest";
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

describe("OTA-safe dictation input device bindings", () => {
  it("reports unsupported and safely falls back on older binaries / iOS", async () => {
    const startDictation = vi.fn(() => true);
    const toggleRecording = vi.fn(() => true);
    const legacyModule: AudioInputNativeModule = {
      startDictation,
      toggleRecording,
      addListener: vi.fn(() => ({ remove: vi.fn() })),
    };

    expect(isInputDeviceSelectionSupportedOn(legacyModule)).toBe(false);
    expect(getInputDevicesOn(legacyModule)).toEqual([]);
    expect(getActiveInputDeviceOn(legacyModule)).toBeNull();
    expect(resolveInputDeviceOn(legacyModule, BUDS.id)).toEqual({
      id: BUDS.id,
      name: "",
      kind: "builtin",
      isDefault: false,
    });
    await expect(switchDictationInputOn(legacyModule, BUDS.id)).resolves.toEqual({
      activeDevice: null,
      switching: false,
      fallbackReason: null,
      targetDevice: null,
    });

    // Critical: older 0-arg native startDictation() must be called with 0 arguments.
    expect(startDictationOn(legacyModule, BUDS.id)).toBe(true);
    expect(startDictation).toHaveBeenCalledTimes(1);
    expect(startDictation.mock.calls[0]).toEqual([]);

    // Listener registration is a safe no-op when unsupported.
    const sub = addExpoTwoWayAudioEventListenerOn<
      ExpoTwoWayAudioEventMap,
      "onAudioInputDevicesChange"
    >(legacyModule, "onAudioInputDevicesChange", () => {});
    sub.remove();
    expect(legacyModule.addListener).not.toHaveBeenCalled();
  });

  it("falls back to toggleRecording(true) when startDictation is absent", () => {
    const toggleRecording = vi.fn(() => true);
    const veryOldModule: AudioInputNativeModule = {
      toggleRecording,
      addListener: vi.fn(() => ({ remove: vi.fn() })),
    };

    expect(startDictationOn(veryOldModule, BUDS.id)).toBe(true);
    expect(toggleRecording).toHaveBeenCalledWith(true);
  });

  it("forwards device queries, startDictation(deviceId), switchDictationInput, and events when supported", async () => {
    const listeners = new Map<string, (ev: unknown) => void>();
    const startDictation = vi.fn(() => true);
    const switchDictationInput = vi.fn(async () => ({
      activeDevice: BUDS,
      switching: false,
      fallbackReason: null,
    }));
    const supportedModule: AudioInputNativeModule = {
      toggleRecording: vi.fn(() => true),
      startDictation,
      getInputDevices: () => [PHONE, BUDS],
      getActiveInputDevice: () => PHONE,
      resolveInputDevice: (deviceId: string) => ({
        id: deviceId,
        name: "",
        kind: "bluetooth",
        isDefault: false,
      }),
      switchDictationInput,
      addListener: vi.fn((eventName: string, listener: (ev: unknown) => void) => {
        listeners.set(eventName, listener);
        return {
          remove: () => {
            listeners.delete(eventName);
          },
        };
      }),
    };

    expect(isInputDeviceSelectionSupportedOn(supportedModule)).toBe(true);
    expect(getInputDevicesOn(supportedModule)).toEqual([PHONE, BUDS]);
    expect(getActiveInputDeviceOn(supportedModule)).toEqual(PHONE);
    expect(resolveInputDeviceOn(supportedModule, BUDS.id)).toEqual({
      id: BUDS.id,
      name: "",
      kind: "bluetooth",
      isDefault: false,
    });

    expect(startDictationOn(supportedModule, BUDS.id)).toBe(true);
    expect(startDictation).toHaveBeenCalledWith(BUDS.id);

    expect(startDictationOn(supportedModule)).toBe(true);
    expect(startDictation).toHaveBeenLastCalledWith(null);

    await expect(switchDictationInputOn(supportedModule, BUDS.id)).resolves.toEqual({
      activeDevice: BUDS,
      switching: false,
      fallbackReason: null,
    });
    expect(switchDictationInput).toHaveBeenCalledWith(BUDS.id);

    const seenDevices: AudioInputDevice[][] = [];
    const sub = addExpoTwoWayAudioEventListenerOn<
      ExpoTwoWayAudioEventMap,
      "onAudioInputDevicesChange"
    >(supportedModule, "onAudioInputDevicesChange", (ev) => {
      seenDevices.push(ev.devices);
    });
    listeners.get("onAudioInputDevicesChange")?.({ devices: [PHONE, BUDS] });
    expect(seenDevices).toEqual([[PHONE, BUDS]]);
    sub.remove();
    expect(listeners.size).toBe(0);
  });
});
