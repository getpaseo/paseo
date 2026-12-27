import type { AudioCaptureStartFailure } from "@/audio";
import type {
  DaemonDictationClientSource,
  RecordingPhase,
  TransportEmptyReason,
  TransportState,
} from "@/dictation";
import { i18n } from "@/i18n/i18next";

export type DictationClient = DaemonDictationClientSource;

export type DictationStatus =
  | { kind: "idle" }
  | { kind: "recording" }
  | { kind: "paused" }
  | { kind: "uploading" }
  | { kind: "failed" }
  // Finished without text; captured audio remains available for retry.
  | { kind: "empty" };

/** Why a dictation ended without a transcript. Reported once, when it happens. */
export type DictationProblem =
  // `reason` is null when the failure came without an explanation.
  | { kind: "failed"; reason: string | null }
  | { kind: "empty"; reason: TransportEmptyReason }
  // The microphone stopped early. Audio captured before that is kept for retry.
  | { kind: "interrupted" }
  // Saving the buffered recording to a local WAV file failed; the recording stays intact.
  | { kind: "save_failed"; reason: string | null };

export interface UseDictationOptions {
  /** What is being dictated to. Changing it abandons the recording or transcription in flight. */
  targetKey: string;
  client: DictationClient | null;
  onTranscript: (text: string, meta: { requestId: string }) => void;
  onPartialTranscript?: (text: string, meta: { requestId: string }) => void;
  onProblem?: (problem: DictationProblem) => void;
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
  canSaveRecording: boolean;
  partialTranscript: string;
  volume: number;
  duration: number;
  startError: AudioCaptureStartFailure | null;
  clearStartError: () => void;
  status: DictationStatus;
  startDictation: () => Promise<void>;
  cancelDictation: () => Promise<void>;
  confirmDictation: () => Promise<void>;
  retryFailedDictation: () => Promise<void>;
  /** Saves the buffered recording as a WAV file without altering or discarding it. */
  saveDictationRecording: () => Promise<void>;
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
