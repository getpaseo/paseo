/**
 * @vitest-environment jsdom
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { AudioInputRouteState } from "@getpaseo/expo-two-way-audio";
import { createNativeDictationAudioInputController } from "@/audio/native-dictation-audio-input";
import { createDeferred } from "@/test-utils/deferred";
import { BUDS, createFakeNativeInputModule, PHONE } from "@/test-utils/fake-native-input-module";
import { useDictationAudioInput } from "./use-dictation-audio-input";

afterEach(cleanup);

describe("useDictationAudioInput", () => {
  it("offers no chooser when the device cannot select an input", () => {
    const fake = createFakeNativeInputModule({ supported: false });
    const controller = createNativeDictationAudioInputController(fake.native);

    const { result } = renderHook(() =>
      useDictationAudioInput({ preferredDeviceId: BUDS.id, controller }),
    );

    expect(result.current).toBeUndefined();
  });

  it("describes the saved microphone as disconnected until it connects", () => {
    const fake = createFakeNativeInputModule({ devices: [PHONE], resolvable: [BUDS] });
    const controller = createNativeDictationAudioInputController(fake.native);

    const { result } = renderHook(() =>
      useDictationAudioInput({ preferredDeviceId: BUDS.id, controller }),
    );

    expect(result.current).toMatchObject({
      devices: [PHONE],
      activeDevice: PHONE,
      preferredDeviceId: BUDS.id,
      disconnectedPreferredDevice: BUDS,
    });

    act(() => fake.emitDevices([PHONE, BUDS]));

    expect(result.current).toMatchObject({
      devices: [PHONE, BUDS],
      disconnectedPreferredDevice: null,
    });
  });

  it("saves the chosen microphone without waiting for it to connect", async () => {
    const connection = createDeferred<AudioInputRouteState>();
    const fake = createFakeNativeInputModule({
      devices: [PHONE, BUDS],
      onSwitch: () => connection.promise,
    });
    const controller = createNativeDictationAudioInputController(fake.native);
    const saved: Array<string | null> = [];

    const { result } = renderHook(() =>
      useDictationAudioInput({
        preferredDeviceId: null,
        onPersistPreferredDeviceId: (deviceId) => saved.push(deviceId),
        controller,
      }),
    );

    act(() => result.current?.onSelectDevice(BUDS.id));

    expect(saved).toEqual([BUDS.id]);
    expect(fake.switchCalls).toEqual([BUDS.id]);
    expect(result.current).toMatchObject({ switching: true, pendingDeviceId: BUDS.id });

    await act(async () =>
      connection.resolve({ activeDevice: BUDS, switching: false, fallbackReason: null }),
    );

    expect(result.current).toMatchObject({
      activeDevice: BUDS,
      switching: false,
      pendingDeviceId: null,
    });
  });
});
