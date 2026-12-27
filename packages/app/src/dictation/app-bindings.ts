import { useDraftStore } from "@/stores/draft-store";
import { useSessionStore } from "@/stores/session-store";
import { appendTranscript } from "@/utils/append-transcript";
import type { DaemonDictationClientSource } from "./daemon-transport-client";

/** Follows the host's client from the store, so a dictation reconnects without its composer. */
export function subscribeHostClient(
  serverId: string,
  listener: (client: DaemonDictationClientSource | null) => void,
): () => void {
  const readClient = () => useSessionStore.getState().sessions[serverId]?.client ?? null;
  let client = readClient();
  listener(client);
  return useSessionStore.subscribe(() => {
    const next = readClient();
    if (next === client) {
      return;
    }
    client = next;
    listener(client);
  });
}

/** Adds a transcript to a draft whose composer is not there to take it. */
export function appendTranscriptToDraft({
  draftKey,
  text,
}: {
  draftKey: string;
  text: string;
}): void {
  const { flushDraftText, replaceDraftText } = useDraftStore.getState();
  flushDraftText(draftKey);
  const draft = useDraftStore.getState().drafts[draftKey];
  // A sent or abandoned draft keeps its record, and its text must not come back.
  const existing = draft?.lifecycle === "active" ? draft.input.text : "";
  replaceDraftText({ draftKey, text: appendTranscript(existing, text) });
}
