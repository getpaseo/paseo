import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { DismissToast } from "@/components/toast-host";
import { resolveDictationMessage } from "@/components/dictation-message";
import { useToast } from "@/contexts/toast-context";
import type { TransportState } from "@/dictation";
import type { DictationStatus } from "@/hooks/use-dictation";

/**
 * Keeps one warning toast on screen while a live recording retries its transcription stream.
 * Once recording stops, the composer bar reports retries on its own.
 */
export function useDictationRetryToast(input: {
  status: DictationStatus;
  transportState: TransportState;
}): void {
  const { status, transportState } = input;
  const { t } = useTranslation();
  const toast = useToast();
  const updateKeyRef = useRef<object>({});
  const dismissRef = useRef<DismissToast | null>(null);

  const isRetryingLive = status.kind === "recording" && transportState.kind === "retrying";
  const message = isRetryingLive ? resolveDictationMessage(t, { status, transportState }) : null;

  useEffect(() => {
    if (message === null) {
      dismissRef.current?.();
      dismissRef.current = null;
      return;
    }
    dismissRef.current = toast.show(message, {
      variant: "warning",
      durationMs: null,
      updateKey: updateKeyRef.current,
      testID: "dictation-retry-toast",
    });
  }, [message, toast]);

  useEffect(() => () => dismissRef.current?.(), []);
}
