import type { AgentTimelineItem } from "../../agent-sdk-types.js";
import { projectedMessageIds, type AgentPromptSource } from "../envelope.js";

interface Candidate {
  id: string;
  text: string;
  source: AgentPromptSource | null;
}

/** The ids of the messages a recipient's history shows it already received. */
export function findSubmitted(
  history: readonly AgentTimelineItem[],
  candidates: readonly Candidate[],
): Set<string> {
  const projected = new Set(history.flatMap(projectedMessageIds));
  const submitted = new Set(
    candidates.filter(({ id }) => projected.has(id)).map((candidate) => candidate.id),
  );
  // A person's prompt sent alone carries no marker, and not every provider keeps its
  // clientMessageId. The history's last user message being that exact text is the evidence left.
  const [only] = candidates;
  const last = history.findLast((item) => item.type === "user_message");
  if (
    candidates.length === 1 &&
    only!.source === null &&
    last &&
    !last.clientMessageId &&
    last.text.trim() === only!.text.trim()
  )
    submitted.add(only!.id);
  return submitted;
}
