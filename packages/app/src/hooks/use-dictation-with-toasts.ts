import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { DismissToast, ToastVariant } from "@/components/toast-host";
import { useToast } from "@/contexts/toast-context";
import {
  useDictation,
  type DictationProblem,
  type UseDictationResult,
} from "@/hooks/use-dictation";

const PROBLEM_TOAST_DURATION_MS = 3200;
const TOAST_TEST_ID = "dictation-toast";

function describeProblem(
  t: TFunction,
  problem: DictationProblem,
): { message: string; variant: ToastVariant } {
  if (problem.kind === "interrupted") {
    return { message: t("message.dictation.recordingInterrupted"), variant: "warning" };
  }
  if (problem.kind === "empty") {
    return problem.reason === "no-audio"
      ? { message: t("message.dictation.empty.noAudio"), variant: "warning" }
      : { message: t("message.dictation.empty.noTranscript"), variant: "info" };
  }
  if (problem.kind === "save_failed") {
    return {
      message: problem.reason
        ? t("message.dictation.saveFailedReason", { reason: problem.reason })
        : t("message.dictation.saveFailed"),
      variant: "error",
    };
  }
  return {
    message: problem.reason
      ? t("message.dictation.transcriptionFailedReason", { reason: problem.reason })
      : t("message.dictation.transcriptionFailed"),
    variant: "error",
  };
}

/**
 * Dictation that says in a toast when it paused or ended without a transcript. Waiting for the
 * host and retries stay silent: the audio is kept and nothing is asked of the user.
 */
export function useDictationWithToasts(
  options: Omit<Parameters<typeof useDictation>[0], "onProblem">,
): UseDictationResult {
  const { t } = useTranslation();
  const toast = useToast();

  const onProblem = useCallback(
    (problem: DictationProblem) => {
      const { message, variant } = describeProblem(t, problem);
      toast.show(message, {
        variant,
        durationMs: PROBLEM_TOAST_DURATION_MS,
        testID: TOAST_TEST_ID,
      });
    },
    [t, toast],
  );

  const dictation = useDictation({ ...options, onProblem });

  const pausedToastKeyRef = useRef<object>({});
  const isPaused = dictation.status.kind === "paused";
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

  return dictation;
}
