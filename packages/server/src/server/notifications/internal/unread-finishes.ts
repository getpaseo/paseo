import { LRUCache } from "lru-cache";
import type { NotificationPlan } from "../../agent-attention-policy.js";

const MAX_AGENTS = 2048;

export interface UnreadFinish {
  agentId: string;
  /** When the agent asked for attention, which identifies the finish. */
  at: number;
}

/**
 * An agent can finish many times while its first finish is unread, for example when it reacts to
 * each event of a background task. Each account hears about an unread finish once. A finish that was
 * not delivered, because the user had the agent on screen, does not count.
 */
export class UnreadFinishes {
  /** Per agent, the finish each account was told of. */
  private readonly heard = new LRUCache<string, Map<string, number>>({ max: MAX_AGENTS });

  planOnce(
    accountId: string,
    finish: UnreadFinish | undefined,
    plan: NotificationPlan,
  ): NotificationPlan {
    if (!finish) return plan;
    const heardByAccount = this.heard.get(finish.agentId);
    if (heardByAccount?.get(accountId) === finish.at) {
      return { inAppRecipientIndex: null, shouldPush: false, suppressedByFocus: false };
    }
    if (plan.shouldPush || plan.inAppRecipientIndex !== null) {
      this.heard.set(
        finish.agentId,
        new Map([...(heardByAccount ?? []), [accountId, finish.at] as const]),
      );
    }
    return plan;
  }

  forget(agentId: string): void {
    this.heard.delete(agentId);
  }
}
