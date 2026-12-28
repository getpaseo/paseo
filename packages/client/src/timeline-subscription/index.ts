import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type {
  OwnedResource,
  OwnedSubscription,
  TimelineSubscription,
} from "../connection/index.js";
import { followSubscription } from "../followed-subscription/index.js";

type TimelineUpdate = Extract<
  SessionOutboundMessage,
  { type: "agent_stream" | "agent.timeline.replacement" | "agent.timeline.rewind" }
>;

/** Local SDK lifecycle messages; these are not additional wire RPCs. */
export type TimelineMessage =
  | TimelineUpdate
  | {
      type: "agent.timeline.subscription_restored";
      payload: { agentId: string; subscriptionId: string };
    }
  | { type: "agent.timeline.error"; payload: { agentId: string; error: string } };

/** Restores live delivery; the consumer owns history reads and gap recovery. */
export function subscribeTimeline(
  agentId: string,
  observation: OwnedSubscription<{ agentIds: string[] }>,
  handler: (message: TimelineMessage) => void,
  reportError: (error: unknown) => void,
): OwnedResource<TimelineSubscription> {
  const { handle, release, closed } = followSubscription<{ agentIds: string[] }, TimelineMessage>({
    observation,
    events: {
      restored: ({ subscriptionId }) => ({
        type: "agent.timeline.subscription_restored",
        payload: { agentId, subscriptionId },
      }),
      update: (message) =>
        message.type === "agent_stream" ||
        message.type === "agent.timeline.replacement" ||
        message.type === "agent.timeline.rewind"
          ? message
          : null,
      failed: (error) => ({ type: "agent.timeline.error", payload: { agentId, error } }),
    },
    handler,
    reportError,
  });
  const timeline: TimelineSubscription = Object.assign(handle, { subscriptionId: null });
  Object.defineProperty(timeline, "subscriptionId", { get: () => observation.subscriptionId });
  return { handle: timeline, release, closed };
}
