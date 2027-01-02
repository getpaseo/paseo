import { isReply } from "./replies.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";

interface Source {
  socket: object;
  modern: boolean;
  active: boolean;
  handshakePending: boolean;
  cancellation: AbortController;
  subscriptions: Map<string, SubscriptionOwner>;
  operations: Set<RetainedOwner>;
}
interface DeliveryOwner {
  source: Source;
  active: boolean;
  allow?: () => boolean;
}
interface RequestOwner extends DeliveryOwner {
  scope: object;
  request: SessionInboundMessage;
}
function isRequestOwner(owner: DeliveryOwner): owner is RequestOwner {
  return "request" in owner;
}
interface ProjectionOwner {
  scope: object;
  source: object;
}
interface RetainedOwner extends DeliveryOwner {
  cancellation: AbortController;
  stop(): void | Promise<void>;
  forget(): void;
  release?: Promise<void>;
}
interface SubscriptionOwner extends RetainedOwner {
  id: string;
  family: string;
  legacySlot: string;
  responseId: string;
}

export interface OwnedOperation {
  readonly source: object;
  readonly signal: AbortSignal;
  emit(message: SessionOutboundMessage): void;
  release(): Promise<void>;
}

export interface OwnedSubscription {
  readonly id: string;
  readonly responseId: string;
  readonly source: object;
  readonly signal: AbortSignal;
  emit(message: SessionOutboundMessage): void;
  emitBinary(frame: Uint8Array): void;
  emitAndWait(message: SessionOutboundMessage): Promise<void>;
  emitBinaryAndWait(frame: Uint8Array): Promise<void>;
  release(): Promise<void>;
}

const BINARY_REPLY_REQUESTS: ReadonlySet<string> = new Set([
  "file_explorer_request",
  "plugin.rpc.invoke.request",
]);

// One registration per context kind; per-session registrations outlive closed sessions in Node.
const requests = new AsyncLocalStorage<RequestOwner>();
const projectionSource = new AsyncLocalStorage<ProjectionOwner>();

/** Source provenance and lifetimes. Domain producers own snapshots, filters and buffering. */
export class SessionDelivery {
  private readonly sources = new Map<object, Source>();
  private readonly proofs = new WeakMap<object, DeliveryOwner>();
  private readonly defaultSource = {};
  private readonly scope = {};
  private closing?: Promise<void>;

  constructor(
    private readonly send: (
      source: object,
      message: SessionOutboundMessage,
    ) => void | Promise<void>,
    private readonly sendBinary: (
      source: object,
      frame: Uint8Array,
    ) => void | Promise<void> = () => {},
    private readonly project: (
      source: object,
      message: SessionOutboundMessage,
    ) => SessionOutboundMessage | null = (_source, message) => message,
    private readonly unexpectedReply: (
      request: SessionInboundMessage,
      message: SessionOutboundMessage,
    ) => void = () => {},
  ) {}

  attach(socket: object, modern: boolean): void {
    if (this.closing) throw new Error("Session delivery is closed");
    const existing = this.sources.get(socket);
    if (existing) {
      if (existing.modern !== modern)
        throw new Error("Cannot renegotiate subscription ownership on an active source");
      return;
    }
    this.sources.set(socket, {
      socket,
      modern,
      active: true,
      handshakePending: true,
      cancellation: new AbortController(),
      subscriptions: new Map(),
      operations: new Set(),
    });
  }

  get currentSource(): object | undefined {
    const projection = projectionSource.getStore();
    if (projection?.scope === this.scope) return projection.source;
    return this.currentRequest?.source.socket;
  }

  private get currentRequest(): RequestOwner | undefined {
    const owner = requests.getStore();
    return owner?.scope === this.scope ? owner : undefined;
  }

  get requestSignal(): AbortSignal {
    const request = this.currentRequest;
    if (!request) throw new Error("Operation has no requesting source");
    return request.source.cancellation.signal;
  }

  forSource<T>(source: object, project: () => T): T {
    if (this.closing) throw new Error("Session delivery is closed");
    return projectionSource.run({ scope: this.scope, source }, project);
  }

  hasLegacySources(): boolean {
    return [...this.sources.values()].some((source) => source.active && !source.modern);
  }

  hasDemand(family: string): boolean {
    return [...this.sources.values()].some(
      (source) =>
        source.active &&
        [...source.subscriptions.values()].some((owner) => owner.active && owner.family === family),
    );
  }

  subscriptionIds(source: object, family: string): string[] {
    return [...(this.sources.get(source)?.subscriptions.values() ?? [])]
      .filter((owner) => owner.active && owner.family === family)
      .map((owner) => owner.id);
  }

  get registrationCount(): number {
    return [...this.sources.values()].reduce(
      (count, source) => count + source.subscriptions.size + source.operations.size,
      0,
    );
  }

  sourceRegistrationCount(socket = this.currentSource): number {
    const source = socket ? this.sources.get(socket) : undefined;
    return source ? source.subscriptions.size + source.operations.size : 0;
  }

  async releaseFamily(family: string): Promise<void> {
    await this.releaseMatching((owner) => owner.family === family);
  }

  async releaseDisallowed(options?: {
    family?: string;
    onRevoke?: (owner: {
      family: string;
      responseId: string;
      emitTerminal: (
        message: Extract<SessionOutboundMessage, { type: "plugin.rpc.closed" }>,
      ) => void;
    }) => void;
  }): Promise<void> {
    const family = options?.family;
    const onRevoke = options?.onRevoke;
    await this.releaseMatching((owner) => {
      if (
        (family !== undefined && owner.family !== family) ||
        owner.allow === undefined ||
        owner.allow()
      ) {
        return false;
      }
      if (owner.active && owner.source.active && onRevoke) {
        onRevoke({
          family: owner.family,
          responseId: owner.responseId,
          emitTerminal: (message) => {
            if (!owner.active || !owner.source.active) return;
            // Terminal close frames must bypass the revoked allow() predicate so clients stop waiting.
            const terminalOwner: DeliveryOwner = { source: owner.source, active: true };
            try {
              this.sendOwned(terminalOwner, message, { bypassProjection: true });
            } finally {
              terminalOwner.active = false;
            }
          },
        });
      }
      return true;
    });
  }

  private async releaseMatching(predicate: (owner: SubscriptionOwner) => boolean): Promise<void> {
    await Promise.all(
      [...this.sources.values()].flatMap((source) =>
        [...source.subscriptions.values()]
          .filter(predicate)
          .map((owner) => this.releaseOwner(owner)),
      ),
    );
  }

  private canDeliver(owner: DeliveryOwner): boolean {
    if (!owner.active || !owner.source.active) return false;
    return owner.allow === undefined || owner.allow();
  }

  isModern(socket: object | undefined): boolean {
    return socket ? this.sources.get(socket)?.modern === true : false;
  }

  async detach(socket: object): Promise<void> {
    const source = this.sources.get(socket);
    if (!source) return;
    source.active = false;
    source.cancellation.abort();
    const owners = [...source.subscriptions.values(), ...source.operations];
    try {
      const results = await Promise.allSettled(owners.map((owner) => this.releaseOwner(owner)));
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        const message = `Session delivery teardown failed: ${failures
          .map((reason) => (reason instanceof Error ? reason.message : String(reason)))
          .join("; ")}`;
        throw new AggregateError(failures, message);
      }
    } finally {
      this.sources.delete(socket);
    }
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(() => this.dispose());
    return this.closing;
  }

  private async dispose(): Promise<void> {
    const releases = [...this.sources.keys()].map((socket) => this.detach(socket));
    const releaseResults = await Promise.allSettled(releases);
    for (const result of releaseResults) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  async request(
    socket: object | undefined,
    request: SessionInboundMessage,
    run: () => Promise<void>,
  ): Promise<void> {
    if (this.closing) throw new Error("Session delivery is closed");
    socket ??= this.defaultSource;
    if (!this.sources.has(socket)) this.attach(socket, false);
    const source = this.sources.get(socket)!;
    const owner: RequestOwner = { scope: this.scope, source, request, active: true };
    try {
      await requests.run(owner, run);
    } finally {
      owner.active = false;
    }
  }

  protocolFailure(
    socket: object,
    failure: {
      requestId?: string;
      requestType?: string;
      error: string;
      code: "invalid_message" | "unknown_schema";
    },
  ): void {
    const source = this.sources.get(socket);
    if (!source?.active) return;
    const message: SessionOutboundMessage =
      failure.requestId !== undefined
        ? { type: "rpc_error", payload: { ...failure, requestId: failure.requestId } }
        : { type: "status", payload: { status: "error", message: failure.error } };
    const owner: DeliveryOwner = { source, active: true };
    try {
      this.sendOwned(owner, message);
    } finally {
      owner.active = false;
    }
  }

  /** The request an admitted message replies to. Events have none, whatever IDs they carry. */
  repliedRequest(
    message: SessionOutboundMessage,
  ): { requestId: string; requestType: SessionInboundMessage["type"] } | undefined {
    const owner = this.proofs.get(message);
    if (!owner || !isRequestOwner(owner)) return undefined;
    const { request } = owner;
    if (!("requestId" in request) || !request.requestId) return undefined;
    return { requestId: request.requestId, requestType: request.type };
  }

  authorizeReply(message: SessionOutboundMessage, socket: object): SessionOutboundMessage | null {
    const projected = this.project(socket, message);
    if (!projected) return null;
    const owner = this.currentRequest;
    if (
      owner?.active &&
      owner.source.active &&
      owner.source.socket === socket &&
      isReply(owner.request, projected)
    )
      this.proofs.set(projected, owner);
    return projected;
  }

  reply(message: SessionOutboundMessage): boolean {
    const owner = this.currentRequest;
    if (!owner) return false;
    if (!isReply(owner.request, message)) {
      if (
        "requestId" in owner.request &&
        "payload" in message &&
        "requestId" in message.payload &&
        message.payload.requestId === owner.request.requestId
      ) {
        this.unexpectedReply(owner.request, message);
      }
      return false;
    }
    if (owner.active && owner.source.active) {
      const reply = owner.source.modern ? message : legacyMessage(message);
      this.sendOwned(owner, reply);
    }
    return true;
  }

  begin(
    family: "plugin-rpc",
    requestedId: string | undefined,
    stop: (id: string) => void | Promise<void>,
    legacySlot: string | undefined,
    options: { allow: () => boolean },
  ): OwnedSubscription;
  begin<F extends string>(
    family: F extends "plugin-rpc" ? never : F,
    requestedId: string | undefined,
    stop: (id: string) => void | Promise<void>,
    legacySlot?: string,
    options?: { allow?: () => boolean },
  ): OwnedSubscription;
  begin(
    family: string,
    requestedId: string | undefined,
    stop: (id: string) => void | Promise<void>,
    legacySlot = family,
    options?: { allow?: () => boolean },
  ): OwnedSubscription {
    const request = this.currentRequest;
    if (!request?.active || !request.source.active)
      throw new Error("Subscription source is closed");
    const source = request.source;
    if (source.modern && (!("requestId" in request.request) || !request.request.requestId))
      throw new Error("Owned subscriptions require a requestId");
    if (source.modern && requestedId !== undefined)
      throw new Error("Subscription IDs are assigned by the host");
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09 once client floor >= v0.8.0.
    if (!source.modern) {
      for (const prior of source.subscriptions.values()) {
        // Best-effort release; a failed stop still forgets the owner and can be retried explicitly.
        if (prior.legacySlot === legacySlot) void this.releaseOwner(prior).catch(() => {});
      }
    }
    const id = randomUUID();
    const responseId = source.modern ? id : requestedId?.trim() || id;
    const owner: SubscriptionOwner = {
      id,
      responseId,
      source,
      family,
      legacySlot,
      active: true,
      allow: options?.allow,
      cancellation: new AbortController(),
      stop: () => stop(id),
      forget: () => {
        source.subscriptions.delete(id);
      },
    };
    source.subscriptions.set(id, owner);
    const tagForSource = (message: SessionOutboundMessage): SessionOutboundMessage =>
      source.modern || message.type === "fs.file.update" || message.type === "checkout_diff_update"
        ? withSubscriptionId(message, responseId)
        : legacyMessage(message);
    return {
      id,
      responseId,
      source: source.socket,
      signal: owner.cancellation.signal,
      emit: (message) => {
        if (!this.canDeliver(owner)) return;
        this.sendOwned(owner, tagForSource(message));
      },
      emitBinary: (frame) => {
        if (!this.canDeliver(owner)) return;
        this.proofs.set(frame, owner);
        void Promise.resolve(this.sendBinary(source.socket, frame)).catch(() => {});
      },
      emitAndWait: async (message) => {
        if (!this.canDeliver(owner)) throw new Error("Subscription source is closed");
        const projected = this.project(source.socket, tagForSource(message));
        if (!projected) return;
        this.proofs.set(projected, owner);
        await this.send(source.socket, projected);
      },
      emitBinaryAndWait: async (frame) => {
        if (!this.canDeliver(owner)) throw new Error("Subscription source is closed");
        this.proofs.set(frame, owner);
        await this.sendBinary(source.socket, frame);
      },
      release: () => this.releaseOwner(owner),
    };
  }

  /** A domain extends the originating request until its asynchronous operation ends. */
  operation(
    accepts: (message: SessionOutboundMessage) => boolean,
    stop: () => void | Promise<void>,
  ): OwnedOperation {
    const request = this.currentRequest;
    if (!request?.active || !request.source.active) throw new Error("Operation source is closed");
    const source = request.source;
    const owner: RetainedOwner = {
      source,
      active: true,
      cancellation: new AbortController(),
      stop,
      forget: () => {
        source.operations.delete(owner);
      },
    };
    source.operations.add(owner);
    return {
      source: source.socket,
      signal: owner.cancellation.signal,
      emit: (message) => {
        if (!owner.active || !source.active || !accepts(message)) return;
        this.sendOwned(owner, message);
      },
      release: () => this.releaseOwner(owner),
    };
  }

  async release(id: string): Promise<void> {
    const source = this.currentRequest?.source;
    const owner =
      source?.subscriptions.get(id) ??
      (source && !source.modern
        ? [...source.subscriptions.values()].find((candidate) => candidate.responseId === id)
        : undefined);
    if (owner) await this.releaseOwner(owner);
  }

  async releaseLegacySlot(slot: string): Promise<void> {
    const source = this.currentRequest?.source;
    if (!source) return;
    if (source.modern)
      throw new Error("Release subscriptions using the server-assigned subscription ID");
    const owner = [...source.subscriptions.values()].find(
      (candidate) => candidate.legacySlot === slot,
    );
    if (owner) await this.releaseOwner(owner);
  }

  /** Lets a binary frame answer the current request, for requests whose reply can be bytes. */
  authorizeBinaryReply(frame: Uint8Array, socket: object): void {
    const owner = this.currentRequest;
    if (
      owner?.active &&
      owner.source.socket === socket &&
      BINARY_REPLY_REQUESTS.has(owner.request.type)
    )
      this.proofs.set(frame, owner);
  }

  permitsBinary(socket: object, frame: Uint8Array): boolean {
    const source = this.sources.get(socket);
    if (!source?.active) return false;
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09 once client floor >= v0.8.0.
    if (!source.modern) return true;
    const owner = this.proofs.get(frame);
    return owner !== undefined && owner.source === source && this.canDeliver(owner);
  }

  permits(socket: object, message: SessionOutboundMessage): boolean {
    const source = this.sources.get(socket);
    if (!source?.active) return false;
    // COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09 once client floor >= v0.8.0.
    if (!source.modern) return true;
    if (
      message.type === "status" &&
      message.payload.status === "server_info" &&
      source.handshakePending
    ) {
      source.handshakePending = false;
      return true;
    }
    const owner = this.proofs.get(message);
    return owner !== undefined && owner.source === source && this.canDeliver(owner);
  }

  private sendOwned(
    owner: DeliveryOwner,
    message: SessionOutboundMessage,
    options?: { bypassProjection?: boolean },
  ): void {
    const projected = options?.bypassProjection
      ? message
      : this.project(owner.source.socket, message);
    if (!projected) return;
    this.proofs.set(projected, owner);
    void Promise.resolve(this.send(owner.source.socket, projected)).catch(() => {});
  }

  private releaseOwner(owner: RetainedOwner): Promise<void> {
    if (owner.release) return owner.release;
    owner.active = false;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const release = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    owner.release = release;
    owner.cancellation.abort();
    const fail = (error: unknown): void => {
      owner.forget();
      if (owner.release === release) owner.release = undefined;
      reject(error);
    };
    try {
      void Promise.resolve(owner.stop()).then(() => {
        owner.forget();
        resolve();
        return undefined;
      }, fail);
    } catch (error) {
      fail(error);
    }
    return release;
  }
}

function withSubscriptionId<T extends SessionOutboundMessage>(
  message: T,
  subscriptionId: string,
): T {
  return "payload" in message
    ? { ...message, payload: { ...message.payload, subscriptionId } }
    : { ...message, subscriptionId };
}

// COMPAT(ownedSubscriptions): added in v0.8.0, remove after 2027-03-09 once client floor >= v0.8.0.
function legacyMessage(message: SessionOutboundMessage): SessionOutboundMessage {
  if (message.type === "terminals_changed") {
    const { workspaceId: _workspaceId, ...payload } = message.payload;
    return { ...message, payload };
  }
  if (
    message.type !== "subscribe_terminal_response" &&
    message.type !== "session.events.set_subscription.response" &&
    message.type !== "agent.timeline.set_subscription.response" &&
    message.type !== "workspace.label.list.response"
  )
    return message;
  if (!("subscriptionId" in message.payload)) return message;
  const { subscriptionId: _subscriptionId, ...payload } = message.payload;
  return { ...message, payload } as SessionOutboundMessage;
}
