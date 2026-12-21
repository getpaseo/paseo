export interface PendingDictationTranscript {
  text: string;
  requestId: string;
  autoSend: boolean;
}

// Transcripts whose confirmation was still in flight when the composer that
// recorded them unmounted (for example on an agent switch). The dictation
// belongs to the conversation it was recorded for, so the finished text is
// held under that conversations key instead of being discarded, and the next
// composer mounted for the same conversation takes it exactly once.
const pendingByKey = new Map<string, PendingDictationTranscript>();

export function stashPendingDictationTranscript(
  key: string,
  entry: PendingDictationTranscript,
): void {
  pendingByKey.set(key, entry);
}

export function takePendingDictationTranscript(key: string): PendingDictationTranscript | null {
  const entry = pendingByKey.get(key);
  if (!entry) {
    return null;
  }
  pendingByKey.delete(key);
  return entry;
}
