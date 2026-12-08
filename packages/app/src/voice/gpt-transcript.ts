import { voiceTranscriptRowId, type StreamItem } from "@/types/stream";
type Speaker = "user" | "assistant";

export interface VoiceCaption {
  id: string;
  speaker: Speaker;
  text: string;
  final: boolean;
  startedAt: Date;
  awaitingSave?: boolean;
}

interface TurnEvent {
  type?: string;
  turn?: { id?: unknown; role?: unknown; transcript?: unknown };
  turn_id?: unknown;
  delta?: unknown;
}

const MAX_VISIBLE_CAPTIONS = 30;

export function updateVoiceCaptions(
  captions: readonly VoiceCaption[],
  payload: string,
): readonly VoiceCaption[] {
  let event: TurnEvent | null;
  try {
    event = JSON.parse(payload);
  } catch {
    return captions;
  }

  switch (event?.type) {
    case "turn.delta":
      return appendVoiceDelta(captions, event);
    case "turn.created":
    case "turn.done":
      return mergeVoiceTurn(captions, event);
    default:
      return captions;
  }
}

function appendVoiceDelta(
  captions: readonly VoiceCaption[],
  event: TurnEvent,
): readonly VoiceCaption[] {
  const { turn_id: id, delta } = event;
  if (typeof id !== "string" || typeof delta !== "string" || !delta) return captions;
  const index = captions.findIndex((caption) => caption.id === id);
  const caption = captions[index];
  return caption && !caption.final
    ? replaceCaption(captions, index, { ...caption, text: caption.text + delta })
    : captions;
}

function mergeVoiceTurn(
  captions: readonly VoiceCaption[],
  event: TurnEvent,
): readonly VoiceCaption[] {
  const { id, role, transcript } = event.turn ?? {};
  if (typeof id !== "string" || !id || (role !== "user" && role !== "assistant")) return captions;

  const final = event.type === "turn.done";
  const index = captions.findIndex((caption) => caption.id === id);
  const previous = captions[index];
  if (previous && (!final || previous.final)) return captions;

  const text =
    typeof transcript === "string" && transcript.trim() ? transcript : (previous?.text ?? "");
  const caption: VoiceCaption = {
    id,
    speaker: role,
    text,
    final,
    startedAt: previous?.startedAt ?? new Date(),
    awaitingSave: final && typeof transcript === "string" && Boolean(transcript.trim()),
  };
  return previous
    ? replaceCaption(captions, index, caption)
    : [...captions.slice(1 - MAX_VISIBLE_CAPTIONS), caption];
}

function replaceCaption(captions: readonly VoiceCaption[], index: number, caption: VoiceCaption) {
  const next = captions.slice();
  next[index] = caption;
  return next;
}

export function appendVoiceCaptionRows(
  head: StreamItem[],
  saved: ReadonlySet<string>,
  captions: readonly VoiceCaption[],
  supportsTurnIds: boolean,
): StreamItem[] {
  const rows: StreamItem[] = [];
  for (const caption of captions) {
    if (!caption.text.trim() || (caption.final && !(supportsTurnIds && caption.awaitingSave)))
      continue;
    const id = voiceTranscriptRowId(caption.id);
    if (saved.has(id)) continue;
    rows.push({
      id,
      kind: "notification",
      sourceType: "notification",
      level: "info",
      timestamp: caption.startedAt,
      message: caption.text,
      voiceTranscript: { speaker: caption.speaker, turnId: caption.id },
    });
  }
  return rows.length ? [...head, ...rows] : head;
}
