import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSharedValue } from "react-native-reanimated";
import type { FileDropContextValue } from "./context";
import type { FileDropSink } from "./types";

/**
 * Shared drop-zone state controller across platforms: owns sink registration, UI-thread
 * drag/suppression flags, and resetting active drag state when the zone becomes disabled.
 */
export function useFileDropZoneController({ disabled }: { disabled: boolean }) {
  const isDragging = useSharedValue(false);
  const suppressed = useSharedValue(false);
  const hasSink = useSharedValue(false);
  const activeGetSink = useRef<(() => FileDropSink | null) | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  useEffect(() => {
    if (disabled) {
      isDragging.value = false;
    }
  }, [disabled, isDragging]);

  const registerSink = useCallback(
    (getSink: () => FileDropSink | null) => {
      activeGetSink.current = getSink;
      hasSink.value = true;
      return () => {
        if (activeGetSink.current === getSink) {
          activeGetSink.current = null;
          hasSink.value = false;
        }
      };
    },
    [hasSink],
  );

  const getSink = useCallback(() => activeGetSink.current?.() ?? null, []);

  const ctx = useMemo<FileDropContextValue>(
    () => ({ isDragging, suppressed, hasSink, registerSink }),
    [isDragging, suppressed, hasSink, registerSink],
  );

  return {
    isDragging,
    suppressed,
    hasSink,
    getSink,
    ctx,
    disabledRef,
  };
}
