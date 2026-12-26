import type {
  SyncCursor,
  SyncErrorCode,
  SyncPageRequest,
  SyncRequest,
  SyncResource,
  SyncResponseMeta,
  SyncResponsePayload,
  SyncUpdatePayload,
} from "@getpaseo/protocol/sync/descriptor";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type {
  OwnedSubscription,
  RevocationNotice,
  SessionDelivery,
} from "../session/owned-subscriptions/index.js";

/** `authorize` throws this to refuse a partition. A client retries any other failure. */
export class SyncRefusedError extends Error {
  constructor(
    public readonly code: SyncErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncRefusedError";
  }
}

/** One change a backend publishes, at its sequence within the partition's epoch. */
export interface SyncLiveFrame<TLive> {
  epoch: string;
  seq: number;
  event: TLive;
}

export type SyncReadResult<TSnapshot, TDelta> =
  | (SyncResponseMeta & { mode: "snapshot"; snapshot: TSnapshot })
  | (SyncResponseMeta & { mode: "changes"; delta: TDelta });

/**
 * Owns a resource's state, its `{ epoch, headSeq }` and its storage. Transport, authorization,
 * per-session projection and subscription lifetimes belong to `handleSyncRequest`.
 */
export interface SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage = SyncPageRequest> {
  /** The state after `cursor`: changes when the cursor is still valid, otherwise a snapshot. */
  read(args: TArgs, cursor?: SyncCursor, page?: TPage): Promise<SyncReadResult<TSnapshot, TDelta>>;
  /** Publishes every change made after this call. Returns the detach function. */
  subscribe(args: TArgs, emit: (frame: SyncLiveFrame<TLive>) => void): () => void;
}

export interface HandleSyncRequestOptions<TArgs, TSnapshot, TDelta, TLive, TPage> {
  resource: SyncResource<string, TArgs, TSnapshot, TDelta, TLive, TPage>;
  backend: SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>;
  delivery: Pick<SessionDelivery, "begin">;
  emitForSource: (message: SessionOutboundMessage, source?: object) => void;
  request: SyncRequest<TArgs, TPage>;
  sourceSocket: object | undefined;
  /**
   * Throws when this session may not read `args`; the message becomes the response error.
   * Throw `SyncRefusedError` for a refusal, so the client discards what it cached.
   */
  authorize: (args: TArgs) => void | Promise<void>;
  /**
   * Live authorization predicate checked for delivery and subscription revocation. A revoked
   * subscription ends with a `forbidden` response.
   */
  allow?: (args: TArgs) => boolean;
  /** Hides what this session may not see from a read result. Sequences stay unchanged. */
  projectResponse?: (
    result: SyncReadResult<TSnapshot, TDelta>,
  ) => SyncReadResult<TSnapshot, TDelta>;
  /** Hides a live event from this session; `null` drops it without advancing `prevSeq`. */
  projectLive?: (event: TLive) => TLive | null;
}

/**
 * Answers `<prefix>.sync.request`. A subscribed request attaches to the backend before it reads,
 * buffers what arrives during the read, then relays only frames newer than the response. Each
 * relayed update carries `prevSeq`: the sequence this subscriber saw last, so a dropped frame is
 * a visible gap while frames this session never sees are not.
 */
export async function handleSyncRequest<TArgs, TSnapshot, TDelta, TLive, TPage>(
  options: HandleSyncRequestOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
): Promise<void> {
  const { resource, backend, delivery, request, authorize } = options;
  const projectResponse = options.projectResponse ?? ((result) => result);
  const respond = (payload: Omit<SyncResponsePayload<TSnapshot, TDelta>, "requestId">): void => {
    options.emitForSource(
      outbound(resource.responseType, { requestId: request.requestId, ...payload }),
      options.sourceSocket,
    );
  };
  const allow = options.allow;
  let owner: OwnedSubscription | undefined;

  try {
    await authorize(request.args);

    if (!request.subscribe) {
      const result = await backend.read(request.args, request.sync, request.page);
      respond(toPayload(projectResponse(result)));
      return;
    }

    let detach: (() => void) | undefined;
    owner = delivery.begin(
      resource.prefix,
      request.subscribe.subscriptionId,
      () => detach?.(),
      `${resource.prefix}:${resource.key(request.args)}`,
      allow && {
        allow: () => allow(request.args),
        // The request's own ID settles it when it is still waiting on the read.
        revoked: (subscriptionId) =>
          outbound(resource.responseType, {
            requestId: request.requestId,
            subscriptionId,
            error: "Session is no longer authorized for this subscription",
            errorCode: "forbidden",
          }) as RevocationNotice,
      },
    );
    const relay = createLiveRelay(owner, resource.updateType, options.projectLive);
    detach = backend.subscribe(request.args, relay.receive);

    const result = projectResponse(await backend.read(request.args, request.sync, request.page));
    if (owner.signal.aborted) {
      await owner.release();
      return;
    }
    respond({ subscriptionId: owner.responseId, ...toPayload(result) });
    relay.start(result);
  } catch (error) {
    const aborted = owner?.signal.aborted === true;
    await owner?.release().catch(() => undefined);
    if (aborted) return;
    respond({
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof SyncRefusedError ? { errorCode: error.code } : {}),
    });
  }
}

function createLiveRelay<TLive>(
  owner: OwnedSubscription,
  updateType: string,
  projectLive: ((event: TLive) => TLive | null) | undefined,
) {
  const buffered: SyncLiveFrame<TLive>[] = [];
  let ready = false;
  let lastEpoch = "";
  let lastSentSeq = 0;

  const send = (frame: SyncLiveFrame<TLive>): void => {
    if (frame.epoch === lastEpoch && frame.seq <= lastSentSeq) return;
    const event = projectLive ? projectLive(frame.event) : frame.event;
    if (event === null) return;
    const payload: SyncUpdatePayload<TLive> = {
      epoch: frame.epoch,
      prevSeq: lastSentSeq,
      seq: frame.seq,
      event,
    };
    owner.emit(outbound(updateType, payload));
    lastEpoch = frame.epoch;
    lastSentSeq = frame.seq;
  };

  return {
    receive: (frame: SyncLiveFrame<TLive>): void => {
      if (owner.signal.aborted) return;
      if (ready) send(frame);
      else buffered.push(frame);
    },
    start: (response: SyncResponseMeta): void => {
      lastEpoch = response.epoch;
      lastSentSeq = response.headSeq;
      ready = true;
      for (const frame of buffered.splice(0)) send(frame);
    },
  };
}

function toPayload<TSnapshot, TDelta>(
  result: SyncReadResult<TSnapshot, TDelta>,
): Omit<SyncResponsePayload<TSnapshot, TDelta>, "requestId"> {
  if (result.mode === "snapshot") {
    const { snapshot, ...sync } = result;
    return { sync, snapshot, error: null };
  }
  const { delta, ...sync } = result;
  return { sync, delta, error: null };
}

// Resources are generic over their prefix, so their messages cannot be narrowed to one member of
// the session union here. The wire schema built by defineSync*Schemas is what validates them.
function outbound(type: string, payload: object): SessionOutboundMessage {
  return { type, payload } as unknown as SessionOutboundMessage;
}
