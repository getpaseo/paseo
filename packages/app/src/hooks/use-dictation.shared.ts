import type { AudioCaptureStartFailure } from "@/audio";
import type {
  DaemonDictationClientSource,
  RecordingPhase,
  TransportEmptyReason,
  TransportFailureCause,
  TransportState,
} from "@/dictation";
import { i18n } from "@/i18n/i18next";

export type DictationClient = DaemonDictationClientSource;

export type DictationStatus =
  | { kind: "idle" }
  | { kind: "recording" }
  | { kind: "paused" }
  | { kind: "uploading" }
  // The recording ended early or could not be transcribed. Its audio is kept for retry.
  | { kind: "failed"; cause: TransportFailureCause; reason: string }
  // Finished without text; captured audio remains available for retry.
  | { kind: "empty"; reason: TransportEmptyReason };

export interface UseDictationOptions {
  /** What is being dictated to. Changing it abandons the recording or transcription in flight. */
  targetKey: string;
  client: DictationClient | null;
  onTranscript: (text: string, meta: { requestId: string }) => void;
  onPartialTranscript?: (text: string, meta: { requestId: string }) => void;
  onError?: (error: Error) => void;
  onPermanentFailure?: (error: Error, context: { requestId: string }) => void;
  canStart?: () => boolean;
  canConfirm?: () => boolean;
  enableDuration?: boolean;
  muteAudioWhileDictating: boolean;
}

export interface UseDictationResult {
  isRecording: boolean;
  isRecordingActive: () => boolean;
  isProcessing: boolean;
  isProcessingActive: () => boolean;
  recordingPhase: RecordingPhase;
  transportState: TransportState;
  hasBufferedAudio: boolean;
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

export const toError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return new Error(error);
  }
  return new Error(i18n.t("common.errors.unexpectedDictationError"));
};
