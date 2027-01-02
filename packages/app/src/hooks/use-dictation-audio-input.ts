import { useCallback, useMemo, useSyncExternalStore } from "react";
import { dictationAudioInput, type DictationAudioInputController } from "@/audio";
import type { DictationInputChooserProps } from "@/components/dictation-controls";

export interface UseDictationAudioInputOptions {
  preferredDeviceId: string | null;
  onPersistPreferredDeviceId?: (deviceId: string | null) => void;
  controller?: DictationAudioInputController;
}

/**
 * Binds the capability-gated native input controller and persisted preference into the
 * declarative props `DictationOverlay` renders. Returns `undefined` when input selection
 * is unsupported (web, desktop, iOS, or older Android OTA binaries).
 */
export function useDictationAudioInput({
  preferredDeviceId,
  onPersistPreferredDeviceId,
  controller = dictationAudioInput,
}: UseDictationAudioInputOptions): DictationInputChooserProps | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) => controller.subscribe(onStoreChange),
    [controller],
  );
  const getSnapshot = useCallback(() => controller.getSnapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const onOpen = useCallback(() => {
    controller.refresh();
  }, [controller]);

  const onSelectDevice = useCallback(
    (deviceId: string | null) => {
      onPersistPreferredDeviceId?.(deviceId);
      void controller.selectDevice(deviceId);
    },
    [controller, onPersistPreferredDeviceId],
  );

  return useMemo(() => {
    if (!snapshot.isSupported) {
      return undefined;
    }
    const disconnectedPreferredDevice =
      preferredDeviceId !== null && !snapshot.devices.some((d) => d.id === preferredDeviceId)
        ? controller.resolveDisconnectedDevice(preferredDeviceId)
        : null;
    return {
      devices: snapshot.devices,
      activeDevice: snapshot.activeDevice,
      preferredDeviceId,
      disconnectedPreferredDevice,
      switching: snapshot.switching,
      pendingDeviceId: snapshot.pendingDeviceId,
      onOpen,
      onSelectDevice,
    };
  }, [controller, onOpen, onSelectDevice, preferredDeviceId, snapshot]);
}
