import type { LocalAudioRecording } from "./local-audio-recording";
import type { DictationTranscriptionTransport } from "./transcription-transport";

export type CaptureFailureOutcome = "failed" | "discarded";

/**
 * Single owner of capture-failure recovery across local recording and transport.
 * Transport decides whether buffered audio is eligible for retry; recording is
 * sealed or discarded to match that exact outcome so UI state and buffer never diverge.
 */
export function failDictationCapture(
  recording: LocalAudioRecording,
  transport: DictationTranscriptionTransport,
  reason: string,
): CaptureFailureOutcome {
  const retainedForRetry = transport.failCapture(reason, recording.asReader());
  if (retainedForRetry) {
    recording.stopAndSeal();
    return "failed";
  }
  recording.stopAndDiscard();
  return "discarded";
}
