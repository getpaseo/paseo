import { LRUCache } from "lru-cache";

const MAX_AGENTS = 2048;

export interface UnreadFinish {
  agentId: string;
  /** When the agent asked for attention, which identifies the finish. */
  at: number;
}

/**
 * An agent can finish many times while its first finish is unread, for example when it reacts to
 * each event of a background task. Each account hears about an unread finish once. An attempt that
 * told nobody, because the user had the agent on screen or no phone was allowed to know, does not
 * count.
 */
export class UnreadFinishes {
  /** Per agent, the finish each account was told of. */
  private readonly heard = new LRUCache<string, Map<string, number>>({ max: MAX_AGENTS });

  hasHeard(accountId: string, finish: UnreadFinish): boolean {
    return this.heard.get(finish.agentId)?.get(accountId) === finish.at;
  }

  markHeard(accountId: string, finish: UnreadFinish): void {
    const byAccount = this.heard.get(finish.agentId) ?? new Map<string, number>();
    byAccount.set(accountId, finish.at);
    this.heard.set(finish.agentId, byAccount);
  }

  forget(agentId: string): void {
    this.heard.delete(agentId);
  }
}
