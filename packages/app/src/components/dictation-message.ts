import type { TFunction } from "i18next";
import type { TransportEmptyReason, TransportState } from "@/dictation";
import type { DictationStatus } from "@/hooks/use-dictation";

const EMPTY_REASON_MESSAGE_KEYS = {
  "no-audio": "message.dictation.empty.noAudio",
  "no-transcript": "message.dictation.empty.noTranscript",
} as const satisfies Record<TransportEmptyReason, string>;

/** What the user needs to know beyond "it is recording" or "it is transcribing". */
export function resolveDictationMessage(
  t: TFunction,
  input: { status: DictationStatus; transportState: TransportState },
): string | null {
  const { status, transportState } = input;
  switch (status.kind) {
    case "idle":
      return null;
    case "paused":
      return t("message.dictation.paused");
    case "recording":
      return resolveRecordingMessage(t, transportState);
    case "uploading":
      return resolveUploadingMessage(t, transportState);
    case "failed":
      return resolveFailedMessage(t, transportState);
    case "empty":
      return t(EMPTY_REASON_MESSAGE_KEYS[status.reason]);
  }
}

function resolveRecordingMessage(t: TFunction, transportState: TransportState): string | null {
  switch (transportState.kind) {
    case "waiting_for_connection":
      return t("message.dictation.status.offlineRecording");
    case "retrying":
      return t("message.dictation.status.retryingRecording", {
        attempt: transportState.attempt,
        max: transportState.maxAttempts,
      });
    case "paused_after_retries":
      return transportState.retryable
        ? t("message.dictation.status.serverUnreachable")
        : t("message.dictation.status.savedLocally", { reason: transportState.reason });
    default:
      return null;
  }
}

function resolveUploadingMessage(t: TFunction, transportState: TransportState): string | null {
  switch (transportState.kind) {
    case "waiting_for_connection":
      return t("message.dictation.status.waitingForHost");
    case "retrying":
      return t("message.dictation.status.retryingTranscription", {
        attempt: transportState.attempt,
        max: transportState.maxAttempts,
      });
    default:
      return null;
  }
}

function resolveFailedMessage(t: TFunction, transportState: TransportState): string {
  if (transportState.kind === "failed" || transportState.kind === "paused_after_retries") {
    return t("message.dictation.status.failedWithReason", { reason: transportState.reason });
  }
  return t("message.dictation.status.failed");
}
