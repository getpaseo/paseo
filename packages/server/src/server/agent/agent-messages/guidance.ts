/**
 * What an agent sender chooses for a recipient with a running turn.
 * queue: wait until the turn ends. steer: enter the running turn. interrupt: replace it.
 */
export type AgentMessageBehavior = "queue" | "steer" | "interrupt";

interface Admission {
  activeTurnBehavior: AgentMessageBehavior;
  /** The recipient has a turn running or starting. */
  running: boolean;
  /** The recipient's provider can take a message into a running turn. */
  canSteer: boolean;
  /** True when a queued message skips the coalescing quiet window on an idle recipient. */
  immediateWhenIdle?: boolean;
}

export const TOP_LEVEL_QUEUED_PROMPT_GUIDANCE =
  "Accepted into the queue. Ordinary prompts wait for an active turn to end. Some provider commands can run alongside an active turn. A separate steer or interrupt sends its own prompt and leaves this prompt queued.";

// A steer or an interrupt goes on its own, so the queued message keeps its place instead of
// riding along.
const STAYS_QUEUED = "This queued message stays in the queue.";

/**
 * Tells the sender, at admission, what happens to its message and how to change it. Built from
 * facts known now, not from the outcome: a provider that can steer may still refuse one steer.
 */
export function describeAgentMessage(admission: Admission): string {
  const { activeTurnBehavior, running, canSteer, immediateWhenIdle } = admission;
  if (activeTurnBehavior === "queue") {
    if (!running)
      return immediateWhenIdle
        ? "The agent is idle, so your message starts a turn now."
        : "Queued. The agent is idle, so your message starts a turn in about 2 seconds.";
    const waiting =
      "Queued, not delivered yet. The agent is working and reads your message when its current turn ends.";
    const followUp = canSteer
      ? 'If you need to send something now, use a separate message with activeTurnBehavior "steer" (it joins the running turn) or "interrupt" (it stops the turn and starts a new one).'
      : 'If you need to send something now, use a separate message with activeTurnBehavior "interrupt" (it stops the turn and starts a new one). This agent\'s provider cannot steer, so "steer" also waits until the current turn ends.';
    return `${waiting} ${followUp} ${STAYS_QUEUED}`;
  }
  if (!running) return "The agent is idle, so your message starts a turn now.";
  if (activeTurnBehavior === "interrupt")
    return "Interrupting the running turn. A new turn starts with your message.";
  return canSteer
    ? "Steering the running turn. The agent reads your message at its next step and keeps working."
    : "This agent's provider cannot steer, so your message is queued until the running turn ends.";
}

/**
 * Tells a subscribed caller how to wait for updates. A caller whose provider cannot steer reads
 * an update only when its current turn ends, so it must not be told to wait inside that turn.
 */
export function describeSubscribedUpdates(callerCanSteer: boolean): string {
  return callerCanSteer
    ? "Do not poll for status; continue with other work or end your turn until updates arrive."
    : "Updates reach you when your current turn ends, not before. If you need one sooner, use get_agent_status or get_agent_activity.";
}
