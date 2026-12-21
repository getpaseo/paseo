import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";
import type { HostObservation } from "../../host-operations/index.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Shared controllable HostObservation test double with strict scoped reply semantics. */
export class ControllableHostObservation implements HostObservation {
  handler?: Parameters<HostObservation["observe"]>[1];
  failure?: (error: unknown) => void;
  released = false;
  initialSnapshot: AgentSnapshotPayload | null;
  readonly observed = createDeferred<void>();
  observeGate?: Deferred<AgentSnapshotPayload | null>;
  replies = new Map<string | null, string | null>();
  readTurnReplyHandler?: (turnId: string | null) => Promise<string | null>;

  constructor(options?: {
    initialSnapshot?: AgentSnapshotPayload | null;
    holdObserve?: boolean;
    replies?: Iterable<readonly [string | null, string | null]>;
    readTurnReply?: (turnId: string | null) => Promise<string | null>;
  }) {
    this.initialSnapshot = options?.initialSnapshot ?? null;
    if (options?.holdObserve) {
      this.observeGate = createDeferred<AgentSnapshotPayload | null>();
    }
    if (options?.replies) {
      for (const [key, value] of options.replies) this.replies.set(key, value);
    }
    this.readTurnReplyHandler = options?.readTurnReply;
  }

  async observe(
    _id: string,
    handler: Parameters<HostObservation["observe"]>[1],
    _signal: AbortSignal,
    onError: (error: unknown) => void,
  ) {
    this.handler = handler;
    this.failure = onError;
    this.observed.resolve();
    const current = this.observeGate ? await this.observeGate.promise : this.initialSnapshot;
    return {
      current,
      readTurnReply: async (turnId: string | null): Promise<string | null> => {
        if (this.readTurnReplyHandler) return this.readTurnReplyHandler(turnId);
        return this.replies.get(turnId) ?? null;
      },
      release: async () => {
        this.released = true;
      },
    };
  }

  emitSnapshot(snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent): void {
    this.handler!(snapshot, event);
  }
}
