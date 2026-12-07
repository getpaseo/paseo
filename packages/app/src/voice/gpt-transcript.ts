type Speaker = "user" | "assistant";

export interface VoiceCaption {
  id: number;
  speaker: Speaker;
  text: string;
  final: boolean;
}

interface WireEvent {
  type?: string;
  item?: { text?: unknown };
  turn?: { role?: unknown; transcript?: unknown };
  delta?: unknown;
  is_final?: unknown;
}

export function updateVoiceCaptions(
  captions: readonly VoiceCaption[],
  payload: string,
): readonly VoiceCaption[] {
  let event: WireEvent | null;
  try {
    event = JSON.parse(payload);
  } catch {
    return captions;
  }
  const caption = parseCaption(event);
  if (!caption) return captions;
  const last = captions.at(-1);
  const finalTurn = event?.type === "turn.done";
  const index = finalTurn
    ? captions.findLastIndex((entry) => entry.speaker === caption.speaker)
    : captions.length - 1;
  const previous = captions[index];
  if (previous?.speaker === caption.speaker) {
    if (finalTurn && previous.final && previous.text === caption.text) return captions;
    if (!previous.final) {
      return captions.with(index, {
        ...caption,
        id: previous.id,
        text: finalTurn ? caption.text : previous.text + caption.text,
      });
    }
  }
  return [...captions.slice(-29), { ...caption, id: (last?.id ?? 0) + 1 }];
}

function parseCaption(event: WireEvent | null): Omit<VoiceCaption, "id"> | null {
  switch (event?.type) {
    case "input_transcript.added":
      return transcriptPart("user", event.item?.text, false);
    case "output_transcript.added":
      return transcriptPart("assistant", event.item?.text, false);
    case "session.input_transcript.delta":
      return transcriptPart("user", event.delta, event.is_final === true);
    case "session.output_transcript.delta":
      return transcriptPart("assistant", event.delta, event.is_final === true);
    case "turn.done": {
      const role = event.turn?.role;
      return role === "user" || role === "assistant"
        ? transcriptPart(role, event.turn?.transcript, true)
        : null;
    }
    default:
      return null;
  }
}

function transcriptPart(
  speaker: Speaker,
  text: unknown,
  final: boolean,
): Omit<VoiceCaption, "id"> | null {
  return typeof text === "string" && text.length > 0 ? { speaker, text, final } : null;
}
