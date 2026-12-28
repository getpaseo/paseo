import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSharedValue } from "react-native-reanimated";
import type { FileDropContextValue } from "./context";
import type { FileDropSink } from "./types";

/**
 * Shared drop-zone state controller across platforms: owns sink registration, UI-thread
 * drag/suppression flags, resetting active drag state when disabled, and the single
 * eligibility check that decides whether a zone can accept or deliver a drop.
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

  const getEligibleSink = useCallback((): FileDropSink | null => {
    if (disabledRef.current || suppressed.value || !hasSink.value) {
      return null;
    }
    return activeGetSink.current?.() ?? null;
  }, [hasSink, suppressed]);

  const ctx = useMemo<FileDropContextValue>(
    () => ({ isDragging, suppressed, hasSink, registerSink }),
    [isDragging, suppressed, hasSink, registerSink],
  );

  return {
    isDragging,
    getEligibleSink,
    ctx,
  };
}
