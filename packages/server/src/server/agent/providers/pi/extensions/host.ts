import type { Logger } from "pino";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentStreamEvent,
} from "../../../agent-sdk-types.js";
import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";
import type { PiAgentMessage } from "../rpc-types.js";
import { PiPermissionResponseError } from "../extension-ui-answer.js";
import { mapPiChildSession, PiChildSessionFollower } from "./child-session.js";
import type {
  PiExtension,
  PiExtensionCustomMapping,
  PiExtensionDialog,
  PiExtensionDialogMapping,
  PiExtensionSession,
  PiExtensionToolCall,
  PiExtensionToolMapping,
  PiExtensionUiReply,
  PiExtensionSessionContext,
} from "./contract.js";

export type PiExtensionOutput<T> = T & {
  subagents: ProviderSubagentInputEvent[];
  events: AgentStreamEvent[];
  hydration: Promise<AgentStreamEvent[]>;
};
export type PiExtensionEventOutput = PiExtensionOutput<
  PiExtensionToolMapping | PiExtensionCustomMapping
>;

interface Session {
  id: string;
  adapter: PiExtensionSession;
}

interface Follower {
  reader: PiChildSessionFollower;
  /** Reads run in order so a final read cannot overtake a tick. */
  pending: Promise<void>;
}

export class PiExtensionHost {
  private readonly sessions: Session[] = [];
  private remainingHydrationBytes: number;
  private readonly followers = new Map<string, Follower>();
  /** Calls that launched a child and have no row of their own, by the call that has it. */
  private readonly launchRows = new Map<string, string>();
  private onFollowEvent?: (event: AgentStreamEvent) => void;
  private followTimer?: ReturnType<typeof setInterval>;
  private pollingExtensions = false;

  constructor(
    extensions: readonly PiExtension[],
    private readonly logger?: Pick<Logger, "warn">,
    hydrationByteBudget = Number.POSITIVE_INFINITY,
    private readonly readChildSession: typeof mapPiChildSession = mapPiChildSession,
    context: PiExtensionSessionContext = {},
  ) {
    this.remainingHydrationBytes = hydrationByteBudget;
    for (const extension of extensions) {
      const adapter = this.safe(extension.id, "createSession", () =>
        extension.createSession(context),
      );
      if (adapter) this.sessions.push({ id: extension.id, adapter });
    }
  }

  /** Live sessions follow child files and adapter polls; replay hosts read each file once. */
  follow(onEvent: (event: AgentStreamEvent) => void): void {
    this.onFollowEvent = onEvent;
    this.followTimer ??= setInterval(() => {
      for (const [id, follower] of this.followers) void this.readFollower(id, follower);
      void this.pollExtensions();
    }, 250);
  }

  close(): void {
    if (this.followTimer) clearInterval(this.followTimer);
    this.followTimer = undefined;
    this.onFollowEvent = undefined;
    this.followers.clear();
  }

  private readFollower(id: string, follower: Follower): Promise<void> {
    follower.pending = follower.pending
      .then(async () => {
        const events = await follower.reader.readNew();
        for (const event of events) {
          this.onFollowEvent?.({ type: "provider_subagent", provider: "pi", event });
        }
        return undefined;
      })
      .catch((error) => {
        this.logger?.warn(
          { err: error, operation: "follow", childId: id },
          "Pi child follow failed",
        );
      });
    return follower.pending;
  }

  private async pollExtensions(): Promise<void> {
    if (this.pollingExtensions || !this.onFollowEvent) return;
    this.pollingExtensions = true;
    try {
      for (const { id, adapter } of this.sessions) {
        const mapping = this.safe(id, "poll", () => adapter.poll?.());
        if (!mapping) continue;
        const output = this.prepare(id, mapping);
        for (const event of output.events) this.onFollowEvent?.(event);
        for (const event of await output.hydration) this.onFollowEvent?.(event);
      }
    } finally {
      this.pollingExtensions = false;
    }
  }

  private safe<T>(id: string, operation: string, call: () => T): T | undefined {
    try {
      return call();
    } catch (error) {
      this.logger?.warn({ err: error, extensionId: id, operation }, "Pi extension adapter failed");
      return undefined;
    }
  }

  mapToolCall(call: PiExtensionToolCall): PiExtensionOutput<PiExtensionToolMapping> | undefined {
    for (const { id, adapter } of this.sessions) {
      const mapping = this.safe(id, "mapToolCall", () => adapter.mapToolCall?.(call));
      if (mapping) {
        this.rememberLaunchRow(call, mapping);
        const prepared = this.safe(id, "prepare", () => this.prepare(id, mapping));
        if (prepared) return prepared;
      }
    }
    return undefined;
  }

  mapCustomMessage(
    message: Extract<PiAgentMessage, { role: "custom" }>,
  ): PiExtensionOutput<PiExtensionCustomMapping> | undefined {
    for (const { id, adapter } of this.sessions) {
      const mapping = this.safe(id, "mapCustomMessage", () => adapter.mapCustomMessage?.(message));
      if (mapping) {
        const prepared = this.safe(id, "prepare", () => this.prepare(id, mapping));
        if (prepared) return prepared;
      }
    }
    return undefined;
  }

  mapRuntimeNotification(message: string): PiExtensionOutput<PiExtensionCustomMapping> | undefined {
    for (const { id, adapter } of this.sessions) {
      const mapping = this.safe(id, "mapRuntimeNotification", () =>
        adapter.mapRuntimeNotification?.(message),
      );
      if (mapping) {
        const prepared = this.safe(id, "prepare", () => this.prepare(id, mapping));
        if (prepared) return prepared;
      }
    }
    return undefined;
  }

  private prepare<T extends PiExtensionToolMapping | PiExtensionCustomMapping>(
    id: string,
    mapping: T,
  ): PiExtensionOutput<T> {
    const subagents = (mapping.subagents ?? []).map((event) => this.launchedByRow(event));
    const events: AgentStreamEvent[] = [
      ...("timeline" in mapping ? (mapping.timeline ?? []) : []).map(
        (item): AgentStreamEvent => ({ type: "timeline", provider: "pi", item }),
      ),
      ...subagents.map(
        (event): AgentStreamEvent => ({ type: "provider_subagent", provider: "pi", event }),
      ),
    ];
    const hydration = (
      this.onFollowEvent ? this.followChildren(mapping) : this.readChildren(mapping)
    ).catch((error): AgentStreamEvent[] => {
      this.logger?.warn(
        { err: error, extensionId: id, operation: "hydrate" },
        "Pi extension adapter failed",
      );
      return [];
    });
    return { ...mapping, subagents, events, hydration };
  }

  private rememberLaunchRow(call: PiExtensionToolCall, mapping: PiExtensionToolMapping): void {
    if (!call.rowCallId || call.rowCallId === call.callId) return;
    const launched = mapping.subagents?.some(
      (event) => event.type === "upsert" && event.toolCallId === call.callId,
    );
    if (launched) this.launchRows.set(call.callId, call.rowCallId);
  }

  /** A rewind removes the children of the rows it retires, so a child names a call that has a row. */
  private launchedByRow(event: ProviderSubagentInputEvent): ProviderSubagentInputEvent {
    if (event.type !== "upsert" || !event.toolCallId) return event;
    const rowCallId = this.launchRows.get(event.toolCallId);
    return rowCallId ? { ...event, toolCallId: rowCallId } : event;
  }

  private async followChildren(
    mapping: PiExtensionToolMapping | PiExtensionCustomMapping,
  ): Promise<AgentStreamEvent[]> {
    for (const { id, file } of mapping.childSessions ?? []) {
      if (!this.followers.has(id)) {
        this.followers.set(id, {
          reader: new PiChildSessionFollower(id, file),
          pending: Promise.resolve(),
        });
      }
    }
    const finished = (mapping.subagents ?? []).flatMap((event) =>
      event.type === "upsert" && event.status && event.status !== "running" ? [event.id] : [],
    );
    const reads = [
      ...new Set([...(mapping.childSessions ?? []).map(({ id }) => id), ...finished]),
    ].flatMap((id) => {
      const follower = this.followers.get(id);
      return follower ? [this.readFollower(id, follower)] : [];
    });
    for (const id of finished) this.followers.delete(id);
    await Promise.all(reads);
    return [];
  }

  private async readChildren(
    mapping: PiExtensionToolMapping | PiExtensionCustomMapping,
  ): Promise<AgentStreamEvent[]> {
    const groups = await Promise.all(
      (mapping.childSessions ?? []).map(async ({ id, file }) => {
        const bytes = Math.min(this.remainingHydrationBytes, 2 * 1024 * 1024);
        if (bytes <= 0) return [];
        this.remainingHydrationBytes -= bytes;
        return (await this.readChildSession(id, file, bytes)).map(
          (event): AgentStreamEvent => ({ type: "provider_subagent", provider: "pi", event }),
        );
      }),
    );
    return groups.flat();
  }

  onToolStart(call: PiExtensionToolCall, provider = "pi"): AgentPermissionRequest | undefined {
    let request: AgentPermissionRequest | undefined;
    for (const { id, adapter } of this.sessions) {
      const candidate = this.safe(id, "onToolStart", () => adapter.onToolStart?.(call, provider));
      request ??= candidate;
    }
    return request;
  }

  onToolEnd(call: PiExtensionToolCall): void {
    for (const { id, adapter } of this.sessions) {
      this.safe(id, "onToolEnd", () => adapter.onToolEnd?.(call));
    }
  }

  mapDialog(dialog: PiExtensionDialog, provider: string): PiExtensionDialogMapping | undefined {
    for (const { id, adapter } of this.sessions) {
      const mapping = this.safe(id, "mapDialog", () => adapter.mapDialog?.(dialog, provider));
      if (mapping) return mapping;
    }
    return undefined;
  }

  respondToPermission(
    request: AgentPermissionRequest,
    response: AgentPermissionResponse,
  ): PiExtensionUiReply | undefined {
    for (const { id, adapter } of this.sessions) {
      let mapped: PiExtensionUiReply | undefined;
      try {
        mapped = adapter.respondToPermission?.(request, response);
      } catch (error) {
        if (error instanceof PiPermissionResponseError) {
          throw error;
        }
        this.logger?.warn(
          { err: error, extensionId: id, operation: "respondToPermission" },
          "Pi extension adapter failed",
        );
        continue;
      }
      if (mapped) return mapped;
    }
    return undefined;
  }
}
