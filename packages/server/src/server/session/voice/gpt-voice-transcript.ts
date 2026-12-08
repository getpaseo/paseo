import { z } from "zod";
import type { GptVoiceHistoryItem } from "./gpt-voice-context.js";

const FinalVoiceTurnSchema = z.object({
  type: z.literal("turn.done"),
  turn: z.object({
    id: z.string().min(1),
    role: z.enum(["user", "assistant"]),
    transcript: z.string(),
  }),
});

export type SavedVoiceTurn = GptVoiceHistoryItem & { turnId: string };

export function captureGptVoiceTranscript(
  persist: (item: SavedVoiceTurn) => Promise<void>,
  onError: (error: unknown) => void,
): (event: unknown) => void {
  const seen = new Set<string>();
  let pending = Promise.resolve();
  return (event) => {
    const parsed = FinalVoiceTurnSchema.safeParse(event);
    if (!parsed.success) return;
    const { id, role, transcript } = parsed.data.turn;
    const text = transcript.trim();
    if (!text || seen.has(id)) return;
    seen.add(id);
    pending = pending.then(() => persist({ role, text, turnId: id }).catch(onError));
  };
}
