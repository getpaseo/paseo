import { LegacyWorkspaces } from "./legacy-workspaces.js";
import type {
  ServerInfoStatusPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import type { DaemonProtocolCodec } from "../daemon-protocol-codec.js";

export type ObservationRequest = { type: SessionInboundMessage["type"] } & Record<string, unknown>;
interface Interest {
  id: string;
  query: ObservationRequest;
}

interface IndexedInterest extends Interest {
  seq: number;
}

const LEGACY_EVENTS_SORTED = [
  "agent_attention_required",
  "agent_permission_request",
  "agent_permission_resolved",
  "project.update",
  "providers_snapshot_update",
] as const;

const LEGACY_EVENTS: ReadonlySet<string> = new Set(LEGACY_EVENTS_SORTED);

function addToIndex<K>(map: Map<K, Set<IndexedInterest>>, key: K, interest: IndexedInterest): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(interest);
}

function removeFromIndex<K>(
  map: Map<K, Set<IndexedInterest>>,
  key: K,
  interest: IndexedInterest,
): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(interest);
  if (set.size === 0) map.delete(key);
}

function deliverUpdate(
  subscriptionId: string,
  update: SessionOutboundMessage,
  deliver: (message: SessionOutboundMessage) => void,
): void {
  // Normalize at the connection edge; all consumers receive the same handle shape.
  deliver(
    ("payload" in update
      ? { ...update, payload: { ...update.payload, subscriptionId } }
      : { ...update, subscriptionId }) as SessionOutboundMessage,
  );
}

// COMPAT(ownedSubscriptions): added in v0.8.0; remove after 2027-03-11 once daemon floor >= v0.8.0.
// Legacy directories retain their connection-wide, last-query-wins semantics.
// IDs below identify local listeners, not independent server subscriptions.
export class LegacySubscriptions {
  private readonly interests = new Map<string, IndexedInterest>();
  private nextSeq = 0;
  private interestRevision = 0;

  // Targeted routing indexes updated on start()/release(). Each Set preserves insertion (seq) order.
  private readonly agentUpdateInterests = new Set<IndexedInterest>();
  private readonly workspaceUpdateInterests = new Set<IndexedInterest>();
  private readonly workspaceLabelUpdateInterests = new Set<IndexedInterest>();
  private readonly browserExecuteInterests = new Set<IndexedInterest>();
  private readonly fileBySubscriptionId = new Map<string, IndexedInterest>();
  private readonly diffBySubscriptionId = new Map<string, IndexedInterest>();
  private readonly terminalsByCwd = new Map<unknown, Set<IndexedInterest>>();
  private readonly terminalsCwdWorkspaceCounts = new Map<unknown, Map<unknown, number>>();
  private readonly terminalById = new Map<unknown, Set<IndexedInterest>>();
  private readonly timelineByAgentId = new Map<string, Set<IndexedInterest>>();
  private readonly byEvent = new Map<string, Set<IndexedInterest>>();

  private readonly workspaces: LegacyWorkspaces | null;
  constructor(
    private readonly info: ServerInfoStatusPayload,
    private readonly send: (message: ObservationRequest) => Promise<void>,
    private readonly browserHost: unknown,
    private readonly codec: Pick<
      DaemonProtocolCodec,
      "parseInbound" | "parseAgentSnapshot" | "matchesBrowserRegistration"
    >,
  ) {
    this.workspaces =
      info.features?.workspaceMultiplicity === true
        ? null
        : new LegacyWorkspaces((value) => this.codec.parseAgentSnapshot(value));
  }

  normalize(message: SessionOutboundMessage): SessionOutboundMessage {
    return this.workspaces?.normalize(message) ?? message;
  }

  prepareRequest(message: SessionInboundMessage): {
    message: SessionInboundMessage;
    receive(message: SessionOutboundMessage): SessionOutboundMessage;
    finish(): Promise<void>;
  } {
    const identity = {
      message,
      receive: (value: SessionOutboundMessage) => value,
      finish: async () => {},
    };
    const workspaces = this.workspaces;
    if (workspaces && message.type === "fetch_workspaces_request") {
      return {
        ...identity,
        message: this.codec.parseInbound({
          type: "fetch_agents_request",
          requestId: message.requestId,
          scope: "active",
          sort: [{ key: "updated_at", direction: "desc" }],
          page: message.page,
          subscribe: message.subscribe,
        }),
        receive: (value) => {
          if (value.type !== "fetch_agents_response") return value;
          if (value.payload.requestId !== message.requestId) return value;
          return {
            type: "fetch_workspaces_response",
            payload: {
              ...value.payload,
              entries: workspaces.read(value.payload.entries, !message.page?.cursor),
              emptyProjects: [],
            },
          };
        },
      };
    }
    if (message.type === "subscribe_terminals_request") {
      return {
        ...identity,
        receive: (value) => {
          if (value.type !== "terminals_changed" || value.payload.cwd !== message.cwd) return value;
          return { ...value, payload: { ...value.payload, requestId: message.requestId } };
        },
      };
    }
    if (message.type === "workspace.label.list.request" && !message.subscribe) {
      return {
        ...identity,
        message: { ...message, subscribe: { subscriptionId: `legacy:${crypto.randomUUID()}` } },
      };
    }
    if (message.type === "checkout.diff.get.request") {
      const subscriptionId = `legacy:${crypto.randomUUID()}`;
      return {
        message: this.codec.parseInbound({
          ...message,
          type: "subscribe_checkout_diff_request",
          subscriptionId,
        }),
        receive: (value) => {
          if (value.type !== "subscribe_checkout_diff_response") return value;
          if (value.payload.requestId !== message.requestId) return value;
          return { ...value, type: "checkout.diff.get.response" };
        },
        finish: () => this.send({ type: "unsubscribe_checkout_diff_request", subscriptionId }),
      };
    }
    return identity;
  }

  start(query: ObservationRequest): Interest {
    const interest: IndexedInterest = {
      id: `legacy:${crypto.randomUUID()}`,
      query,
      seq: this.nextSeq++,
    };
    this.interests.set(interest.id, interest);
    this.indexInterest(interest);
    this.interestRevision++;
    return interest;
  }

  request({ id, query }: Interest): ObservationRequest | null {
    switch (query.type) {
      case "fetch_agents_request":
      case "fetch_workspaces_request":
      case "workspace.label.list.request":
        return { ...query, subscribe: { subscriptionId: id } };
      case "fs.file.subscribe.request":
      case "subscribe_checkout_diff_request":
        return { ...query, subscriptionId: id };
      case "agent.timeline.set_subscription.request":
        if (!this.info.features?.selectiveAgentTimeline) return null;
        return { ...query, agentIds: [...this.timelineByAgentId.keys()].sort() };
      case "session.events.set_subscription.request":
        if (!this.info.features?.explicitEventSubscriptions) return null;
        return {
          ...query,
          events: this.legacyEventMembers(),
        };
      case "browser.host.register.request":
        if (!this.codec.matchesBrowserRegistration(this.browserHost, query)) {
          throw new Error(
            "This daemon requires browser_host registration in the client's hello capabilities",
          );
        }
        return null; // Older hosts register in hello.
      default:
        return query;
    }
  }

  private legacyEventMembers(): string[] {
    const result: string[] = [];
    if (this.byEvent.size <= LEGACY_EVENTS.size) {
      for (const event of this.byEvent.keys()) {
        if (isLegacyEvent(event)) result.push(event);
      }
      result.sort();
      return result;
    }
    for (const event of LEGACY_EVENTS_SORTED) {
      if (this.byEvent.has(event)) result.push(event);
    }
    return result;
  }

  release(id: string): ObservationRequest | null {
    const interest = this.interests.get(id);
    if (!interest) return null;
    this.interests.delete(id);
    this.unindexInterest(interest);
    this.interestRevision++;
    const { query } = interest;
    switch (query.type) {
      case "agent.timeline.set_subscription.request":
      case "session.events.set_subscription.request":
        return this.request(interest);
      case "fs.file.subscribe.request":
        return { type: "fs.file.unsubscribe.request", subscriptionId: id };
      case "subscribe_checkout_diff_request":
        return { type: "unsubscribe_checkout_diff_request", subscriptionId: id };
      case "subscribe_terminal_request":
        if (this.terminalById.has(query.terminalId)) return null;
        return { type: "unsubscribe_terminal_request", terminalId: query.terminalId };
      case "subscribe_terminals_request":
        if (this.terminalsCwdWorkspaceCounts.get(query.cwd)?.has(query.workspaceId)) return null;
        return {
          type: "unsubscribe_terminals_request",
          cwd: query.cwd,
          workspaceId: query.workspaceId,
        };
      default:
        // Directory slots have no release RPC. Detach the local listener.
        return null;
    }
  }

  owns(message: SessionOutboundMessage): boolean {
    if (this.hasPrimaryMatch(message)) return true;
    if (this.byEvent.size === 0) return false;
    return this.byEvent.has(
      message.type === "status" ? `status.${message.payload.status}` : message.type,
    );
  }

  private hasPrimaryMatch(message: SessionOutboundMessage): boolean {
    switch (message.type) {
      case "agent_update":
        return this.agentUpdateInterests.size > 0;
      case "workspace_update":
        return this.workspaceUpdateInterests.size > 0;
      case "workspace.label.update":
        return this.workspaceLabelUpdateInterests.size > 0;
      case "browser.automation.execute.request":
        return this.browserExecuteInterests.size > 0;
      case "fs.file.update":
        return (
          message.payload.subscriptionId !== undefined &&
          this.fileBySubscriptionId.has(message.payload.subscriptionId)
        );
      case "checkout_diff_update":
        return (
          message.payload.subscriptionId !== undefined &&
          this.diffBySubscriptionId.has(message.payload.subscriptionId)
        );
      case "terminals_changed":
        return this.terminalsByCwd.has(message.payload.cwd);
      case "terminal_stream_exit":
        return this.terminalById.has(message.payload.terminalId);
      case "agent_stream":
      case "agent.timeline.replacement":
      case "agent.timeline.rewind":
        return this.timelineByAgentId.has(message.payload.agentId);
      default:
        return false;
    }
  }

  receive(
    message: SessionOutboundMessage,
    deliver: (message: SessionOutboundMessage) => void,
  ): void {
    const workspaceUpdates =
      this.workspaces && message.type === "agent_update"
        ? this.workspaces.update(message)
        : undefined;
    this.dispatchUpdate(message, deliver);
    if (workspaceUpdates) {
      for (let i = 0; i < workspaceUpdates.length; i++) {
        this.dispatchUpdate(workspaceUpdates[i]!, deliver);
      }
    }
    if (message.type === "agent_stream" && message.payload.event.type === "attention_required") {
      const { agentId, event } = message.payload;
      this.dispatchUpdate(
        {
          type: "agent_attention_required",
          payload: {
            agentId,
            reason: event.reason,
            timestamp: event.timestamp,
            shouldNotify: event.shouldNotify,
            ...(event.notification ? { notification: event.notification } : {}),
          },
        },
        deliver,
      );
    }
  }

  private dispatchUpdate(
    update: SessionOutboundMessage,
    deliver: (message: SessionOutboundMessage) => void,
  ): void {
    let lastSeq = -1;
    let revision: number;
    const deliverInterest = (interest: IndexedInterest) => {
      if (this.interestRevision !== revision || interest.seq <= lastSeq) return;
      lastSeq = interest.seq;
      deliverUpdate(interest.id, update, deliver);
    };
    // Observers can synchronously change registrations during delivery.
    do {
      revision = this.interestRevision;
      this.dispatchInterests(update, deliverInterest);
    } while (this.interestRevision !== revision);
  }

  private dispatchInterests(
    update: SessionOutboundMessage,
    deliver: (interest: IndexedInterest) => void,
  ): void {
    const eventSet =
      this.byEvent.size > 0
        ? this.byEvent.get(
            update.type === "status" ? `status.${update.payload.status}` : update.type,
          )
        : undefined;

    switch (update.type) {
      case "agent_update":
        this.deliverMergedSets(this.agentUpdateInterests, eventSet, deliver);
        return;
      case "workspace_update":
        this.deliverMergedSets(this.workspaceUpdateInterests, eventSet, deliver);
        return;
      case "workspace.label.update":
        this.deliverMergedSets(this.workspaceLabelUpdateInterests, eventSet, deliver);
        return;
      case "browser.automation.execute.request":
        this.deliverMergedSets(this.browserExecuteInterests, eventSet, deliver);
        return;
      case "fs.file.update":
        this.deliverMergedSingle(
          update.payload.subscriptionId !== undefined
            ? this.fileBySubscriptionId.get(update.payload.subscriptionId)
            : undefined,
          eventSet,
          deliver,
        );
        return;
      case "checkout_diff_update":
        this.deliverMergedSingle(
          update.payload.subscriptionId !== undefined
            ? this.diffBySubscriptionId.get(update.payload.subscriptionId)
            : undefined,
          eventSet,
          deliver,
        );
        return;
      case "terminals_changed":
        this.deliverMergedSets(this.terminalsByCwd.get(update.payload.cwd), eventSet, deliver);
        return;
      case "terminal_stream_exit":
        this.deliverMergedSets(this.terminalById.get(update.payload.terminalId), eventSet, deliver);
        return;
      case "agent_stream":
      case "agent.timeline.replacement":
      case "agent.timeline.rewind":
        this.deliverMergedSets(
          this.timelineByAgentId.get(update.payload.agentId),
          eventSet,
          deliver,
        );
        return;
      default:
        if (eventSet) {
          for (const interest of eventSet) deliver(interest);
        }
        return;
    }
  }

  private deliverMergedSingle(
    single: IndexedInterest | undefined,
    eventSet: Set<IndexedInterest> | undefined,
    deliver: (interest: IndexedInterest) => void,
  ): void {
    if (!single) {
      if (eventSet) {
        for (const interest of eventSet) deliver(interest);
      }
      return;
    }
    if (!eventSet) {
      deliver(single);
      return;
    }
    let deliveredSingle = false;
    for (const interest of eventSet) {
      if (!deliveredSingle && single.seq < interest.seq) {
        deliver(single);
        deliveredSingle = true;
      }
      deliver(interest);
    }
    if (!deliveredSingle) {
      deliver(single);
    }
  }

  private deliverMergedSets(
    primarySet: Set<IndexedInterest> | undefined,
    eventSet: Set<IndexedInterest> | undefined,
    deliver: (interest: IndexedInterest) => void,
  ): void {
    const hasPrimary = primarySet !== undefined && primarySet.size > 0;
    if (!hasPrimary) {
      if (eventSet) {
        for (const interest of eventSet) deliver(interest);
      }
      return;
    }
    if (!eventSet) {
      for (const interest of primarySet) deliver(interest);
      return;
    }
    const itA = primarySet.values();
    const itB = eventSet.values();
    let nextA = itA.next();
    let nextB = itB.next();
    while (!nextA.done && !nextB.done) {
      if (nextA.value.seq < nextB.value.seq) {
        deliver(nextA.value);
        nextA = itA.next();
      } else {
        deliver(nextB.value);
        nextB = itB.next();
      }
    }
    while (!nextA.done) {
      deliver(nextA.value);
      nextA = itA.next();
    }
    while (!nextB.done) {
      deliver(nextB.value);
      nextB = itB.next();
    }
  }

  private indexInterest(interest: IndexedInterest): void {
    const { id, query } = interest;
    switch (query.type) {
      case "fetch_agents_request":
        this.agentUpdateInterests.add(interest);
        break;
      case "fetch_workspaces_request":
        this.workspaceUpdateInterests.add(interest);
        break;
      case "workspace.label.list.request":
        this.workspaceLabelUpdateInterests.add(interest);
        break;
      case "browser.host.register.request":
        this.browserExecuteInterests.add(interest);
        break;
      case "fs.file.subscribe.request":
        this.fileBySubscriptionId.set(id, interest);
        break;
      case "subscribe_checkout_diff_request":
        this.diffBySubscriptionId.set(id, interest);
        break;
      case "subscribe_terminals_request": {
        addToIndex(this.terminalsByCwd, query.cwd, interest);
        let byWorkspace = this.terminalsCwdWorkspaceCounts.get(query.cwd);
        if (!byWorkspace) {
          byWorkspace = new Map();
          this.terminalsCwdWorkspaceCounts.set(query.cwd, byWorkspace);
        }
        byWorkspace.set(query.workspaceId, (byWorkspace.get(query.workspaceId) ?? 0) + 1);
        break;
      }
      case "subscribe_terminal_request":
        addToIndex(this.terminalById, query.terminalId, interest);
        break;
      case "agent.timeline.set_subscription.request":
        for (const agentId of query.agentIds as string[]) {
          addToIndex(this.timelineByAgentId, agentId, interest);
        }
        break;
      case "session.events.set_subscription.request":
        for (const event of query.events as string[]) {
          addToIndex(this.byEvent, event, interest);
        }
        break;
      default:
        break;
    }
  }

  private unindexInterest(interest: IndexedInterest): void {
    const { id, query } = interest;
    switch (query.type) {
      case "fetch_agents_request":
        this.agentUpdateInterests.delete(interest);
        break;
      case "fetch_workspaces_request":
        this.workspaceUpdateInterests.delete(interest);
        break;
      case "workspace.label.list.request":
        this.workspaceLabelUpdateInterests.delete(interest);
        break;
      case "browser.host.register.request":
        this.browserExecuteInterests.delete(interest);
        break;
      case "fs.file.subscribe.request":
        this.fileBySubscriptionId.delete(id);
        break;
      case "subscribe_checkout_diff_request":
        this.diffBySubscriptionId.delete(id);
        break;
      case "subscribe_terminals_request": {
        removeFromIndex(this.terminalsByCwd, query.cwd, interest);
        const byWorkspace = this.terminalsCwdWorkspaceCounts.get(query.cwd);
        if (byWorkspace) {
          const remaining = (byWorkspace.get(query.workspaceId) ?? 0) - 1;
          if (remaining > 0) {
            byWorkspace.set(query.workspaceId, remaining);
          } else {
            byWorkspace.delete(query.workspaceId);
            if (byWorkspace.size === 0) this.terminalsCwdWorkspaceCounts.delete(query.cwd);
          }
        }
        break;
      }
      case "subscribe_terminal_request":
        removeFromIndex(this.terminalById, query.terminalId, interest);
        break;
      case "agent.timeline.set_subscription.request":
        for (const agentId of query.agentIds as string[]) {
          removeFromIndex(this.timelineByAgentId, agentId, interest);
        }
        break;
      case "session.events.set_subscription.request":
        for (const event of query.events as string[]) {
          removeFromIndex(this.byEvent, event, interest);
        }
        break;
      default:
        break;
    }
  }
}

function isLegacyEvent(event: string): boolean {
  return LEGACY_EVENTS.has(event);
}
