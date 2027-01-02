import type { TFunction } from "i18next";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { DismissToast, ToastVariant } from "@/components/toast-host";
import { useToast } from "@/contexts/toast-api-context";
import {
  dictationStore,
  selectIsCapturePaused,
  type DictationNotice,
  type DictationStore,
} from "@/dictation";

const NOTICE_TOAST_DURATION_MS = 3200;
const TOAST_TEST_ID = "dictation-toast";

function describeNotice(
  t: TFunction,
  notice: DictationNotice,
): { message: string; variant: ToastVariant } {
  switch (notice.kind) {
    case "microphone_busy":
      return { message: t("message.dictation.microphoneBusy"), variant: "warning" };
    case "saved_to_draft":
      return { message: t("message.dictation.savedToDraft"), variant: "info" };
    case "interrupted":
      return { message: t("message.dictation.recordingInterrupted"), variant: "warning" };
    case "empty":
      return notice.reason === "no-audio"
        ? { message: t("message.dictation.empty.noAudio"), variant: "warning" }
        : { message: t("message.dictation.empty.noTranscript"), variant: "info" };
    case "save_failed":
      return {
        message: notice.reason
          ? t("message.dictation.saveFailedReason", { reason: notice.reason })
          : t("message.dictation.saveFailed"),
        variant: "error",
      };
    case "failed":
      return {
        message: notice.reason
          ? t("message.dictation.transcriptionFailedReason", { reason: notice.reason })
          : t("message.dictation.transcriptionFailed"),
        variant: "error",
      };
    case "input_fallback_disconnected":
      return { message: t("message.dictation.input.switchedToPhoneMic"), variant: "warning" };
    case "input_fallback_connect_failed":
      return {
        message: notice.deviceName
          ? t("message.dictation.input.couldNotConnect", { device: notice.deviceName })
          : t("message.dictation.input.switchedToPhoneMic"),
        variant: "warning",
      };
  }
}

/**
 * Says in a toast when a dictation paused or ended without its transcript in the composer.
 * Mounted once, so a dictation whose composer is gone still reports, and none reports twice.
 * Waiting for the host and retries stay silent: the audio is kept and nothing is asked of the user.
 */
export function DictationToasts({ store = dictationStore }: { store?: DictationStore }): null {
  const { t } = useTranslation();
  const toast = useToast();

  useEffect(
    () =>
      store.subscribeNotices((notice) => {
        const { message, variant } = describeNotice(t, notice);
        toast.show(message, {
          variant,
          durationMs: NOTICE_TOAST_DURATION_MS,
          testID: TOAST_TEST_ID,
        });
      }),
    [store, t, toast],
  );

  const pausedToastKeyRef = useRef<object>({});
  const isPaused = useStore(store, selectIsCapturePaused);
  useEffect(() => {
    if (!isPaused) {
      return;
    }
    let ended = false;
    let dismiss: DismissToast | null = null;
    const showPaused = () => {
      if (ended) {
        return;
      }
      dismiss = toast.show(t("message.dictation.recordingPaused"), {
        variant: "warning",
        durationMs: null,
        updateKey: pausedToastKeyRef.current,
        testID: TOAST_TEST_ID,
        // Another toast can take the only slot while the microphone is still silent.
        onDismiss: (reason) => {
          if (reason === "replaced") {
            toast.whenIdle?.(showPaused);
          }
        },
      });
    };
    showPaused();
    return () => {
      ended = true;
      dismiss?.();
    };
  }, [isPaused, t, toast]);

  return null;
}
