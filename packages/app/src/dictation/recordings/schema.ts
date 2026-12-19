import { z } from "zod";
import type { DictationEmptyReason } from "@/dictation/result";
import type { DictationRecording } from "./types";

const EMPTY_REASONS = [
  "no-audio",
  "no-transcript",
] as const satisfies readonly DictationEmptyReason[];

const DictationRecordingOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pending") }),
  z.object({ kind: z.literal("transcribed"), text: z.string() }),
  // A reason this version does not know reads as "no transcript" rather than hiding the entry.
  z.object({ kind: z.literal("empty"), reason: z.enum(EMPTY_REASONS).catch("no-transcript") }),
  z.object({ kind: z.literal("failed"), error: z.string() }),
]);

const DictationRecordingSchema = z.object({
  id: z.string().min(1),
  createdAt: z.number().finite(),
  durationMs: z.number().finite().nonnegative(),
  outcome: DictationRecordingOutcomeSchema,
});

const DictationSegmentsSchema = z.array(z.string());

/** A stored recording entry, or null when it is malformed. */
export function parseDictationRecording(value: unknown): DictationRecording | null {
  const result = DictationRecordingSchema.safeParse(value);
  return result.success ? result.data : null;
}

/** Stored audio segments, or null when they are malformed. */
export function parseDictationSegments(value: unknown): string[] | null {
  const result = DictationSegmentsSchema.safeParse(value);
  return result.success ? result.data : null;
}

/** Parses a stored JSON file; a truncated or corrupt file reads as undefined. */
export function parseStoredJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}
