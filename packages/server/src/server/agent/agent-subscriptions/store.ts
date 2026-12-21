/** Persisted sentinel for an idle subscription that has no settled turn ID yet. */
export const INITIAL_IDLE_BASELINE = "settled:initial";

export interface AgentSubscription {
  id: string;
  subscriberAgentId: string;
  targetAgentId: string;
  /** Null when the target lives on the local daemon. */
  targetServerId: string | null;
  /** True only when auto-created by attached `create_agent`; cleared eagerly on human detach. */
  boundToParent: boolean;
  /** Last settled turn or outcome token delivered (or intentionally suppressed) to this subscriber. */
  lastNotifiedTurnId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSubscriptionUpsertInput {
  subscriberAgentId: string;
  targetAgentId: string;
  targetServerId: string | null;
  boundToParent: boolean;
  /** When provided, sets or updates `lastNotifiedTurnId`; when undefined, preserves existing value on update (or null on insert). */
  lastNotifiedTurnId?: string | null;
}

export interface AgentSubscriptionStore {
  list(): Promise<AgentSubscription[]>;
  listBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]>;
  listByTarget(targetAgentId: string, targetServerId: string | null): Promise<AgentSubscription[]>;
  get(
    subscriberAgentId: string,
    targetAgentId: string,
    targetServerId: string | null,
  ): Promise<AgentSubscription | null>;
  upsert(input: AgentSubscriptionUpsertInput): Promise<AgentSubscription>;
  updateLastNotifiedTurnId(id: string, turnId: string | null): Promise<void>;
  remove(id: string): Promise<boolean>;
  removeEdge(
    subscriberAgentId: string,
    targetAgentId: string,
    targetServerId: string | null,
  ): Promise<boolean>;
  removeParentBoundForTarget(
    targetAgentId: string,
    targetServerId: string | null,
  ): Promise<AgentSubscription[]>;
  removeBySubscriber(subscriberAgentId: string): Promise<AgentSubscription[]>;
  removeByTarget(
    targetAgentId: string,
    targetServerId: string | null,
  ): Promise<AgentSubscription[]>;
}
