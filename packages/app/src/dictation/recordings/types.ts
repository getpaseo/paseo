import type { DictationEmptyReason } from "@/dictation/result";

export type DictationRecordingOutcome =
  // Saved before transcription started; still pending if the app quit or lost the host.
  | { kind: "pending" }
  | { kind: "transcribed"; text: string }
  | { kind: "empty"; reason: DictationEmptyReason }
  | { kind: "failed"; error: string };

export interface DictationRecording {
  id: string;
  createdAt: number;
  durationMs: number;
  outcome: DictationRecordingOutcome;
}

/**
 * Device storage for recordings. Metadata and audio are kept apart so listing never
 * reads audio. Every load validates what it read and skips malformed entries.
 */
export interface DictationRecordingBackend {
  listMetadata(): Promise<DictationRecording[]>;
  /**
   * Stores a recording's audio and metadata together. A backend without transactions
   * writes the audio first and removes it again if the metadata write fails.
   */
  writeRecording(recording: DictationRecording, segments: string[]): Promise<void>;
  /** Replaces a recording's metadata only if it still exists. Returns whether it did. */
  updateMetadata(
    id: string,
    update: (recording: DictationRecording) => DictationRecording,
  ): Promise<boolean>;
  readSegments(id: string): Promise<string[] | null>;
  remove(id: string): Promise<void>;
  /**
   * Removes what an interrupted save or a corrupt write left behind: audio without
   * valid metadata and metadata without audio.
   */
  removeUnfinished(): Promise<void>;
}
