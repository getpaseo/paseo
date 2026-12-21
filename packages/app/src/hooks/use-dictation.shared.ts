import type { AudioCaptureStartFailure } from "@/audio";
import type { PendingDictationTranscript } from "@/dictation/pending-dictation";
import type { DictationResult } from "@/dictation/result";
import { i18n } from "@/i18n/i18next";

export type DictationStatus =
  | { kind: "idle" }
  | { kind: "recording" }
  | { kind: "paused" }
  | { kind: "uploading" }
  | { kind: "failed" }
  // Finished without text; captured audio remains available for retry.
  | Extract<DictationResult, { kind: "empty" }>;

export interface UseDictationOptions {
  client: import("@getpaseo/client/internal/daemon-client").DaemonClient | null;
  onTranscript: (text: string, meta: { requestId: string }) => void;
  onPartialTranscript?: (text: string, meta: { requestId: string }) => void;
  onError?: (error: Error) => void;
  onPermanentFailure?: (error: Error, context: { requestId: string }) => void;
  canStart?: () => boolean;
  canConfirm?: () => boolean;
  enableDuration?: boolean;
  /**
   * Identifies the conversation a dictation belongs to. When set, a transcript
   * that finishes after the composer unmounts mid-confirmation is kept under
   * this key and delivered to the next composer mounted with the same key
   * instead of being silently discarded.
   */
  pendingKey?: string;
  /**
   * Read when a confirmation starts. The result is recorded with a transcript
   * that ends up delivered after a remount, so the composer can still honor
   * an armed send-after-transcript.
   */
  isAutoSendArmed?: () => boolean;
  /**
   * Receives a pending transcript delivered on mount. When omitted, pending
   * transcripts are delivered through onTranscript.
   */
  onPendingTranscript?: (entry: PendingDictationTranscript) => void;
}

export interface UseDictationResult {
  isRecording: boolean;
  isRecordingActive: () => boolean;
  isProcessing: boolean;
  partialTranscript: string;
  volume: number;
  duration: number;
  error: string | null;
  startError: AudioCaptureStartFailure | null;
  clearStartError: () => void;
  status: DictationStatus;
  startDictation: () => Promise<void>;
  cancelDictation: () => Promise<void>;
  confirmDictation: () => Promise<void>;
  retryFailedDictation: () => Promise<void>;
  discardFailedDictation: () => void;
  reset: () => void;
}

export const DURATION_TICK_MS = 1000;
export const PCM_DICTATION_FORMAT = "audio/pcm;rate=16000;bits=16";

export const toError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return new Error(error);
  }
  return new Error(i18n.t("common.errors.unexpectedDictationError"));
};
