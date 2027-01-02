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
  reader: Pick<PiChildSessionFollower, "readNew">;
  /** Active read loop for this follower so ticks never overlap or build unbounded chains. */
  inFlight?: Promise<void>;
  /** Requests one sequential follow-up read when an explicit update/final read arrives mid-read. */
  rerun: boolean;
}

export interface PiExtensionHostOptions {
  logger?: Pick<Logger, "warn">;
  hydrationByteBudget?: number;
  readChildSession?: typeof mapPiChildSession;
  context?: PiExtensionSessionContext;
  createChildFollower?: (id: string, file: string) => Pick<PiChildSessionFollower, "readNew">;
}

export class PiExtensionHost {
  private readonly sessions: Session[] = [];
  private readonly logger?: Pick<Logger, "warn">;
  private remainingHydrationBytes: number;
  private readonly readChildSession: typeof mapPiChildSession;
  private readonly createChildFollower: (
    id: string,
    file: string,
  ) => Pick<PiChildSessionFollower, "readNew">;
  private readonly followers = new Map<string, Follower>();
  /** Calls that launched a child and have no row of their own, by the call that has it. */
  private readonly launchRows = new Map<string, string>();
  private onFollowEvent?: (event: AgentStreamEvent) => void;
  private followTimer?: ReturnType<typeof setInterval>;
  private pollingExtensions = false;
  private closed = false;

  constructor(extensions: readonly PiExtension[], options: PiExtensionHostOptions = {}) {
    this.logger = options.logger;
    this.remainingHydrationBytes = options.hydrationByteBudget ?? Number.POSITIVE_INFINITY;
    this.readChildSession = options.readChildSession ?? mapPiChildSession;
    this.createChildFollower =
      options.createChildFollower ?? ((id, file) => new PiChildSessionFollower(id, file));
    const context = options.context ?? {};
    for (const extension of extensions) {
      const adapter = this.safe(extension.id, "createSession", () =>
        extension.createSession(context),
      );
      if (adapter) this.sessions.push({ id: extension.id, adapter });
    }
  }

  /** Live sessions follow child files and adapter polls; replay hosts read each file once. */
  follow(onEvent: (event: AgentStreamEvent) => void): void {
    if (this.closed) return;
    this.onFollowEvent = onEvent;
    if (!this.followTimer) {
      this.followTimer = setInterval(() => {
        if (this.closed) return;
        for (const [id, follower] of this.followers) void this.readFollower(id, follower);
        void this.pollExtensions();
      }, 250);
      this.followTimer.unref?.();
    }
  }

  close(): void {
    this.closed = true;
    if (this.followTimer) clearInterval(this.followTimer);
    this.followTimer = undefined;
    this.onFollowEvent = undefined;
    this.followers.clear();
  }

  private readFollower(
    id: string,
    follower: Follower,
    options: { rerunIfBusy?: boolean } = {},
  ): Promise<void> {
    if (this.closed || !this.onFollowEvent) return Promise.resolve();
    if (follower.inFlight) {
      if (options.rerunIfBusy) follower.rerun = true;
      return follower.inFlight;
    }
    const run = (async () => {
      try {
        do {
          follower.rerun = false;
          await this.readFollowerOnce(id, follower);
        } while (follower.rerun && !this.closed && this.onFollowEvent);
      } finally {
        follower.inFlight = undefined;
        follower.rerun = false;
      }
    })();
    follower.inFlight = run;
    return run;
  }

  private async readFollowerOnce(id: string, follower: Follower): Promise<void> {
    if (this.closed || !this.onFollowEvent) return;
    try {
      const events = await follower.reader.readNew();
      for (const event of events) {
        if (this.closed || !this.onFollowEvent) return;
        this.onFollowEvent({ type: "provider_subagent", provider: "pi", event });
      }
    } catch (error) {
      if (this.closed) return;
      this.logger?.warn({ err: error, operation: "follow", childId: id }, "Pi child follow failed");
    }
  }

  private async pollExtensions(): Promise<void> {
    if (this.closed || this.pollingExtensions || !this.onFollowEvent) return;
    this.pollingExtensions = true;
    try {
      for (const { id, adapter } of this.sessions) {
        if (this.closed || !this.onFollowEvent) return;
        const mapping = this.safe(id, "poll", () => adapter.poll?.());
        if (!mapping) continue;
        const output = this.prepare(id, mapping);
        for (const event of output.events) {
          if (this.closed || !this.onFollowEvent) return;
          this.onFollowEvent(event);
        }
        await output.hydration;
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
    const hydration = this.hydrateChildren(mapping).catch((error): AgentStreamEvent[] => {
      this.logger?.warn(
        { err: error, extensionId: id, operation: "hydrate" },
        "Pi extension adapter failed",
      );
      return [];
    });
    return { ...mapping, subagents, events, hydration };
  }

  private hydrateChildren(
    mapping: PiExtensionToolMapping | PiExtensionCustomMapping,
  ): Promise<AgentStreamEvent[]> {
    if (this.closed) return Promise.resolve([]);
    if (this.onFollowEvent) return this.followChildren(mapping);
    return this.readChildren(mapping);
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
    if (this.closed) return [];
    for (const { id, file } of mapping.childSessions ?? []) {
      if (!this.followers.has(id)) {
        this.followers.set(id, {
          reader: this.createChildFollower(id, file),
          rerun: false,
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
      return follower ? [this.readFollower(id, follower, { rerunIfBusy: true })] : [];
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
