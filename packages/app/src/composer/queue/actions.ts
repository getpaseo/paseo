import type { AgentQueueModel } from "@/agent-queue";
import type { UserComposerAttachment } from "@/attachments/types";
import type { SendBehavior } from "@/composer/input/state";
import { toStagedProviderSwitch, type StagedProviderSwitch } from "@/composer/provider-switch";

export interface RestoredQueuedMessage {
  text: string;
  attachments: UserComposerAttachment[];
  /** The switch the message was queued with, to stage again. */
  providerSwitch: StagedProviderSwitch | null;
}

interface WithdrawInput {
  model: Pick<AgentQueueModel, "withdraw">;
  messageId: string;
  /** The message left the queue before the host got the request. */
  alreadySending: () => void;
}

/** Moves a queued message back into the composer. Only the host can say it is still queued. */
export async function editQueuedMessage(
  input: WithdrawInput & { restore: (message: RestoredQueuedMessage) => void },
): Promise<void> {
  const result = await input.model.withdraw(input.messageId);
  if (!result) return;
  if (!result.withdrawn) {
    input.alreadySending();
    return;
  }
  input.restore({
    text: result.item.text,
    attachments: (result.item.attachments ?? []).map((attachment) => ({
      kind: "agent_attachment",
      attachment,
    })),
    providerSwitch: result.item.providerSwitch
      ? toStagedProviderSwitch(result.item.providerSwitch)
      : null,
  });
}

export async function cancelQueuedMessage(input: WithdrawInput): Promise<void> {
  const result = await input.model.withdraw(input.messageId, { optimistic: true });
  if (result && !result.withdrawn) input.alreadySending();
}

export async function sendQueuedMessageNow(input: {
  model: Pick<AgentQueueModel, "promote">;
  messageId: string;
  sendBehavior: SendBehavior;
  /** Subscribes to newly delivered live queue IDs so scroll pins on the exact commit they land. */
  subscribeDelivered?: (onDelivered: () => void) => () => void;
  onMessageSent?: () => void;
}): Promise<void> {
  let notifiedSent = false;
  let resolvePendingWait: (() => void) | null = null;
  const notifySent = () => {
    if (!notifiedSent) {
      notifiedSent = true;
      input.onMessageSent?.();
    }
    resolvePendingWait?.();
  };
  const unsubscribe =
    input.onMessageSent && input.subscribeDelivered ? input.subscribeDelivered(notifySent) : null;
  try {
    const result = await input.model.promote(
      input.messageId,
      input.sendBehavior === "interrupt" ? "interrupt" : "steer",
    );
    if (!result?.promoted) return;
    // COMPAT(agentQueuePromotePending): added in v0.22.1, remove after 2027-06-01.
    // A pending answer means the host accepted the promotion but has not dispatched
    // it yet, so the response alone must not mark the message sent. Stay subscribed
    // until the queue stream reports the landing, which fires notifySent; without a
    // delivered subscription there is nothing to wait for.
    if (result.pending) {
      if (unsubscribe) {
        await new Promise<void>((resolve) => {
          resolvePendingWait = resolve;
        });
      }
      return;
    }
    // COMPAT(agentQueuePromoteDispatchedIds): added in v0.20.2, remove after 2027-06-01.
    // Hosts that return `dispatchedIds` report exact admission: empty means stopped/failed before
    // admission, so do not jump the scroll position; older hosts omit the field.
    if (result.dispatchedIds !== undefined && result.dispatchedIds.length === 0) return;
    notifySent();
  } finally {
    unsubscribe?.();
  }
}
