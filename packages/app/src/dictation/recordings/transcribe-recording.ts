import {
  DictationStreamSender,
  type DictationStreamClient,
} from "@/dictation/dictation-stream-sender";
import { completeDictation } from "@/dictation/result";
import { PCM_DICTATION_FORMAT } from "@/hooks/use-dictation.shared";
import type { DictationRecordingOutcome } from "./types";

/** Sends saved audio through a fresh dictation stream and reports what came back. */
export async function transcribeRecording(
  client: DictationStreamClient,
  segments: string[],
): Promise<DictationRecordingOutcome> {
  const sender = new DictationStreamSender({ client, format: PCM_DICTATION_FORMAT });
  try {
    for (const segment of segments) {
      sender.enqueueSegment(segment);
    }
    const { text } = await sender.finish(segments.length - 1);
    // The saved audio stays on the device whatever comes back, so nothing is cleared here.
    return completeDictation({
      finalText: text,
      partialText: "",
      recording: { getSegmentCount: () => segments.length, clearAll: () => undefined },
    });
  } finally {
    sender.dispose();
  }
}
