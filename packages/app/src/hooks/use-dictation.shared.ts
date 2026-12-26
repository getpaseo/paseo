import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { AudioCaptureStartFailure } from "@/audio";
import type { DictationStreamClient } from "@/dictation/dictation-stream-sender";
import type { DictationResult } from "@/dictation/result";
import { i18n } from "@/i18n/i18next";

export interface DictationClient extends DictationStreamClient {
  subscribeConnectionStatus(listener: (status: { status: string }) => void): () => void;
  on<TType extends SessionOutboundMessage["type"]>(
    type: TType,
    handler: (message: Extract<SessionOutboundMessage, { type: TType }>) => void,
  ): () => void;
}

export type DictationStatus =
  | { kind: "idle" }
  | { kind: "recording" }
  | { kind: "paused" }
  | { kind: "uploading" }
  | { kind: "failed" }
  // Finished without text; captured audio remains available for retry.
  | Extract<DictationResult, { kind: "empty" }>;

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
  /** Saves the failed recording as a WAV file; it stays available for Retry. */
  saveFailedDictation: () => Promise<void>;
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
