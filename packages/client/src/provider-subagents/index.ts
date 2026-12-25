import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  HostFeatureUnsupportedError,
  type DaemonClient,
  type FetchAgentTimelineCursor,
  type FetchAgentTimelineDirection,
  type ProviderSubagentTimelinePayload,
} from "../daemon-client.js";
import type { PaseoRequestOptions } from "../index.js";

type ProviderSubagentUpdate = Extract<
  SessionOutboundMessage,
  { type: "agent.provider_subagents.update" }
>["payload"];
type ProviderSubagentTimelineUpdate = Extract<ProviderSubagentUpdate, { kind: "timeline" }>;

/** A subagent the provider runs inside an agent's session. It is not a Paseo child agent. */
export type PaseoProviderSubagent = Extract<ProviderSubagentUpdate, { kind: "upsert" }>["subagent"];

export interface PaseoProviderSubagentListOptions extends PaseoRequestOptions {
  includeArchived?: boolean;
}

export interface PaseoProviderSubagentListResult {
  readonly subagents: readonly PaseoProviderSubagent[];
}

export interface PaseoProviderSubagentArchiveOptions extends PaseoRequestOptions {
  /** Archive only these. Omit for every finished subagent. */
  subagentIds?: string[];
  /** Archive only the finished subagents under this one. */
  parentSubagentId?: string | null;
}

export interface PaseoProviderSubagentArchiveResult {
  readonly archived: ReadonlyArray<{ readonly subagentId: string; readonly archivedAt: string }>;
  readonly skippedIds: readonly string[];
}

export interface PaseoProviderSubagentTimelineOptions extends PaseoRequestOptions {
  direction?: FetchAgentTimelineDirection;
  cursor?: FetchAgentTimelineCursor;
  limit?: number;
}

export type PaseoProviderSubagentTimelineResult = Omit<
  ProviderSubagentTimelinePayload,
  "requestId" | "error"
>;

export type PaseoProviderSubagentEvent =
  | { readonly type: "upsert"; readonly subagent: PaseoProviderSubagent }
  | {
      readonly type: "timeline";
      readonly subagentId: string;
      readonly provider: ProviderSubagentTimelineUpdate["provider"];
      readonly item: ProviderSubagentTimelineUpdate["item"];
      readonly timestamp: string;
      readonly seq: number;
      readonly epoch: string;
    }
  | { readonly type: "remove"; readonly subagentId: string }
  /** Events resume after a reconnect. Some were missed; list again. */
  | { readonly type: "subscription_restored" }
  | { readonly type: "error"; readonly error: string };

/** Call it to stop. `ready` resolves once events are being delivered. */
export type PaseoProviderSubagentsSubscription = (() => void) & {
  readonly ready: Promise<void>;
  release(): Promise<void>;
};

export interface PaseoAgentProviderSubagentsHandle {
  list(options?: PaseoProviderSubagentListOptions): Promise<PaseoProviderSubagentListResult>;
  /** Archives finished subagents; running ones are reported in `skippedIds`. */
  archive(
    options?: PaseoProviderSubagentArchiveOptions,
  ): Promise<PaseoProviderSubagentArchiveResult>;
  timeline(
    subagentId: string,
    options?: PaseoProviderSubagentTimelineOptions,
  ): Promise<PaseoProviderSubagentTimelineResult>;
  /**
   * Delivers live events only. Await `ready` before `list()` so no change falls between them.
   * A subscription the host refuses delivers an `error` event and is released.
   */
  subscribe(
    handler: (event: PaseoProviderSubagentEvent) => void,
  ): PaseoProviderSubagentsSubscription;
}

export function createProviderSubagentsHandle(input: {
  client: DaemonClient;
  parentAgentId: string;
  own: <T extends { release(): Promise<void> }>(create: () => T) => T;
}): PaseoAgentProviderSubagentsHandle {
  const { client, parentAgentId, own } = input;
  return {
    list: async (options) => {
      const { subagents } = await client.listProviderSubagents(parentAgentId, {
        includeArchived: options?.includeArchived,
        requestId: options?.requestId,
        timeout: options?.timeoutMs,
      });
      return { subagents };
    },
    archive: async (options) => {
      const { archived, skippedIds } = await client.archiveProviderSubagents(parentAgentId, {
        subagentIds: options?.subagentIds,
        parentSubagentId: options?.parentSubagentId,
        requestId: options?.requestId,
        timeout: options?.timeoutMs,
      });
      return { archived, skippedIds };
    },
    timeline: async (subagentId, options = {}) => {
      const { timeoutMs, ...query } = options;
      const {
        requestId: _requestId,
        error: _error,
        ...page
      } = await client.fetchProviderSubagentTimeline(parentAgentId, subagentId, {
        ...query,
        timeout: timeoutMs,
      });
      return page;
    },
    subscribe: (handler) => {
      // A host that is not connected yet has said nothing about its features; wait for it.
      const info = client.getLastServerInfoMessage();
      // COMPAT(providerSubagents): added in v0.1.107, remove gate after 2027-01-12.
      if (info && info.features?.providerSubagents !== true) {
        throw new HostFeatureUnsupportedError(
          "providerSubagents",
          "Update the host to follow provider subagents.",
        );
      }
      return own(() => subscribe(client, parentAgentId, handler));
    },
  };
}

function subscribe(
  client: DaemonClient,
  parentAgentId: string,
  handler: (event: PaseoProviderSubagentEvent) => void,
): PaseoProviderSubagentsSubscription {
  const observation = client.observeEvents(["agent.provider_subagents.update"]);
  let established = false;
  let released = false;
  const notify = (event: PaseoProviderSubagentEvent) => {
    if (released) return;
    try {
      handler(event);
    } catch (error) {
      console.error("Provider subagent handler failed", error);
    }
  };
  const release = () => {
    released = true;
    return observation.release();
  };
  const stop = () => {
    // Use the public release entry point so the owning API also forgets this handle.
    void subscription
      .release()
      .catch((error) => console.error("Provider subagent subscription cleanup failed", error));
  };
  const fail = (error: unknown) => {
    notify({ type: "error", error: error instanceof Error ? error.message : String(error) });
    stop();
  };
  const subscription: PaseoProviderSubagentsSubscription = Object.assign(stop, {
    ready: observation.ready.then(() => undefined),
    release,
  });
  observation.subscribe({
    snapshot: () => {
      if (established) notify({ type: "subscription_restored" });
      established = true;
    },
    update: (message) => {
      if (message.type !== "agent.provider_subagents.update") return;
      const event = toEvent(message.payload, parentAgentId);
      if (event) notify(event);
    },
    error: fail,
  });
  void subscription.ready.catch(fail);
  return subscription;
}

function toEvent(
  update: ProviderSubagentUpdate,
  parentAgentId: string,
): PaseoProviderSubagentEvent | null {
  if (update.kind === "upsert") {
    const { subagent } = update;
    return subagent.parentAgentId === parentAgentId ? { type: "upsert", subagent } : null;
  }
  if (update.parentAgentId !== parentAgentId) return null;
  if (update.kind === "remove") return { type: "remove", subagentId: update.subagentId };
  const { subagentId, provider, item, timestamp, seq, epoch } = update;
  return { type: "timeline", subagentId, provider, item, timestamp, seq, epoch };
}
