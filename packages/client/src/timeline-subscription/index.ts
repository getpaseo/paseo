import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  closable,
  type OwnedResource,
  type OwnedSubscription,
  type TimelineSubscription,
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
): TimelineSubscription {
  const { handle: followed } = followSubscription<{ agentIds: string[] }, TimelineMessage>({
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
  return withSubscriptionId(followed, () => observation.subscriptionId);
}

/**
 * Makes a timeline subscription ownable. It reports no close of its own, so its two endings are
 * watched here: a release through the returned handle, and the error event.
 */
export function ownableTimeline(
  subscribe: (handler: (message: TimelineMessage) => void) => TimelineSubscription,
  handler: (message: TimelineMessage) => void,
  reportError: (error: unknown) => void,
): OwnedResource<TimelineSubscription> {
  // Created first: subscribing may deliver an error before it returns.
  const lifetime = closable(() => timeline.release());
  const timeline = subscribe((message) => {
    if (message.type === "agent.timeline.error") lifetime.close();
    handler(message);
  });
  const stop = () => {
    void lifetime.release().catch(reportError);
  };
  const handle = withSubscriptionId(
    Object.assign(stop, { ready: timeline.ready, release: lifetime.release }),
    () => timeline.subscriptionId,
  );
  return { handle, release: lifetime.release, closed: lifetime.closed };
}

function withSubscriptionId(
  subscription: (() => void) & Pick<TimelineSubscription, "ready" | "release">,
  subscriptionId: () => string | null,
): TimelineSubscription {
  const timeline: TimelineSubscription = Object.assign(subscription, { subscriptionId: null });
  Object.defineProperty(timeline, "subscriptionId", { get: subscriptionId });
  return timeline;
}
