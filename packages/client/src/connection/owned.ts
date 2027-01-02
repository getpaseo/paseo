import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

export type SubscriptionSnapshot<T> = T & { subscriptionId: string };

export interface SubscriptionObserver<T> {
  snapshot(snapshot: T): void;
  update(message: SessionOutboundMessage): void;
  /** A binary frame the host addressed to this subscription; the payload is a view. */
  binary?(payload: Uint8Array): void;
  error?(error: unknown): void;
}

/** A stable local lifetime. IDs change on reconnect; legacy IDs identify local listeners only. */
export interface OwnedSubscription<T> {
  readonly subscriptionId: string | null;
  readonly ready: Promise<SubscriptionSnapshot<T>>;
  /**
   * Settles once it has ended and its teardown has finished: released, aborted or failed. Never
   * rejects, also when the release itself failed.
   */
  readonly closed: Promise<void>;
  subscribe(observer: SubscriptionObserver<SubscriptionSnapshot<T>>): () => void;
  release(): Promise<void>;
}

/** Something an API releases on dispose(), unless it has closed first. */
export interface OwnedResource<Handle> {
  /** What the caller of the API holds. */
  handle: Handle;
  release(): Promise<void>;
  closed: Promise<void>;
}

export type Own = <Handle>(create: () => OwnedResource<Handle>) => Handle;

/** An observation is its own handle. */
export function observationResource<T extends OwnedSubscription<unknown>>(
  observation: T,
): OwnedResource<T> {
  return {
    handle: observation,
    release: () => observation.release(),
    closed: observation.closed,
  };
}

/**
 * Gives a `closed` signal to something that has none: it closes on release or on `close()`. The
 * handle is the release itself.
 */
export function closable(
  release: () => void | Promise<void>,
): OwnedResource<() => Promise<void>> & { close(): void } {
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const releaseThenClose = async () => {
    try {
      await release();
    } finally {
      close();
    }
  };
  return { handle: releaseThenClose, release: releaseThenClose, close, closed };
}

interface Registration {
  start(): void;
  disconnected(error?: Error): void;
  receive(message: SessionOutboundMessage): void;
  receiveBinary(payload: Uint8Array): void;
  release(): Promise<void>;
}

type Update = { message: SessionOutboundMessage } | { binary: Uint8Array };

export interface OwnedSubscriptionsHost {
  release(subscriptionId: string): Promise<void>;
  failed(error: unknown): void;
}

const MAX_BOOTSTRAP_UPDATES = 128;

/** Transport routing and lifetime only; query semantics remain with each domain. */
export class OwnedSubscriptions {
  private readonly registrations = new Set<Registration>();
  private readonly routes = new Map<string, Registration>();
  private generation = 0;
  private connected = false;
  private terminalError: Error | undefined;

  constructor(private readonly host: OwnedSubscriptionsHost) {}

  observe<T>(
    request: (accept: (snapshot: T) => void) => Promise<T>,
    signal?: AbortSignal,
    requestFailed?: () => void,
  ): OwnedSubscription<T> {
    let id: string | null = null;
    let snapshot: SubscriptionSnapshot<T> | undefined;
    let pending: Promise<void> | null = null;
    let teardown: Promise<void> | null = null;
    let disposed = false;
    let terminalError: Error | undefined;
    let overflow = false;
    const buffered: Update[] = [];
    const observers = new Set<SubscriptionObserver<SubscriptionSnapshot<T>>>();
    let resolve!: (snapshot: SubscriptionSnapshot<T>) => void;
    let reject!: (error: unknown) => void;
    const ready = new Promise<SubscriptionSnapshot<T>>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    void ready.catch(() => {});
    let settleClosed!: () => void;
    const closed = new Promise<void>((accept) => {
      settleClosed = accept;
    });

    const deliver = (observer: SubscriptionObserver<SubscriptionSnapshot<T>>, update?: Update) => {
      try {
        if (update && "binary" in update) observer.binary?.(update.binary);
        else if (update) observer.update(update.message);
        else if (snapshot) observer.snapshot(snapshot);
      } catch (error) {
        this.host.failed(error);
      }
    };
    const notifyError = (
      observer: SubscriptionObserver<SubscriptionSnapshot<T>>,
      error: unknown,
    ) => {
      try {
        observer.error?.(error);
      } catch (failure) {
        this.host.failed(failure);
      }
    };
    const releaseId = async () => {
      const released = id;
      id = null;
      if (!released) return;
      this.routes.delete(released);
      await this.host.release(released);
    };
    const buffer = (update: Update) => {
      if (buffered.length < MAX_BOOTSTRAP_UPDATES && !overflow) buffered.push(update);
      else {
        buffered.length = 0;
        overflow = true;
      }
    };
    const detach = () => {
      disposed = true;
      signal?.removeEventListener("abort", abort);
      observers.clear();
      buffered.length = 0;
    };
    const registration: Registration = {
      start: () => {
        if (disposed || pending || id || !this.connected) return;
        const generation = this.generation;
        pending = request((value) => {
          if (generation !== this.generation) return;
          assertSubscriptionSnapshot(value);
          id = value.subscriptionId;
          snapshot = value;
          buffered.length = 0;
          overflow = false;
          if (disposed) return;
          this.routes.set(id, registration);
          for (const observer of observers) deliver(observer);
        })
          .then(() => {
            if (generation === this.generation && !disposed) {
              if (!snapshot) throw new Error("The host omitted its subscription snapshot");
              resolve(snapshot);
            }
            return undefined;
          })
          .catch((error) => {
            if (generation !== this.generation) return;
            reject(error);
            for (const observer of observers) notifyError(observer, error);
            void handle.release().catch(this.host.failed);
            this.host.failed(error);
            requestFailed?.();
            return undefined;
          })
          .finally(() => {
            pending = null;
            if (generation !== this.generation && !disposed) registration.start();
          });
      },
      disconnected: (error) => {
        id = null;
        snapshot = undefined;
        buffered.length = 0;
        overflow = false;
        if (error === undefined || disposed) return;
        terminalError = error;
        reject(error);
        // The transport is gone, so there is no subscription ID left to release.
        pending = null;
        const listeners = [...observers];
        detach();
        this.registrations.delete(registration);
        // Notify after the connection owner finishes its state transition.
        queueMicrotask(() => {
          for (const observer of listeners) notifyError(observer, error);
          settleClosed();
        });
      },
      receive: (message) => {
        if (disposed || ("payload" in message && Object.is(message.payload, snapshot))) return;
        buffer({ message });
        for (const observer of observers) deliver(observer, { message });
      },
      receiveBinary: (payload) => {
        if (disposed) return;
        // Bytes wait only for the first observer; retaining them after would hold every frame.
        if (observers.size === 0) buffer({ binary: payload });
        for (const observer of observers) deliver(observer, { binary: payload });
      },
      release: () => {
        if (teardown) return teardown;
        detach();
        if (id) this.routes.delete(id);
        // A host that already accepted keeps `ready` resolved, even if released in the same tick.
        if (snapshot) resolve(snapshot);
        else reject(new Error("Subscription released"));
        teardown = (async () => {
          try {
            await pending;
            await releaseId();
          } finally {
            this.registrations.delete(registration);
            settleClosed();
          }
        })();
        return teardown;
      },
    };
    const abort = () => {
      void handle.release().catch(this.host.failed);
    };
    const handle: OwnedSubscription<T> = {
      get subscriptionId() {
        return id;
      },
      ready,
      closed,
      release: registration.release,
      subscribe: (observer) => {
        if (terminalError !== undefined) {
          notifyError(observer, terminalError);
          return () => {};
        }
        if (disposed) throw new Error("Subscription released");
        observers.add(observer);
        if (overflow) {
          overflow = false;
          snapshot = undefined;
          void releaseId()
            .then(() => {
              registration.start();
              return undefined;
            })
            .catch(this.host.failed);
        } else {
          deliver(observer);
          for (const update of buffered) deliver(observer, update);
        }
        return () => {
          observers.delete(observer);
        };
      },
    };
    this.registrations.add(registration);
    if (this.terminalError !== undefined) registration.disconnected(this.terminalError);
    else if (signal?.aborted) abort();
    else {
      signal?.addEventListener("abort", abort, { once: true });
      registration.start();
    }
    return handle;
  }

  owns(message: SessionOutboundMessage): boolean {
    const payload = "payload" in message ? message.payload : message;
    return (
      "subscriptionId" in payload &&
      typeof payload.subscriptionId === "string" &&
      this.routes.has(payload.subscriptionId)
    );
  }

  receive(message: SessionOutboundMessage): void {
    const payload = "payload" in message ? message.payload : message;
    if ("subscriptionId" in payload && typeof payload.subscriptionId === "string")
      this.routes.get(payload.subscriptionId)?.receive(message);
  }

  receiveBinary(subscriptionId: string, payload: Uint8Array): void {
    this.routes.get(subscriptionId)?.receiveBinary(payload);
  }

  connecting(): void {
    this.terminalError = undefined;
  }

  restore(): void {
    this.terminalError = undefined;
    this.connected = true;
    for (const registration of this.registrations) registration.start();
  }

  disconnected(error?: Error): void {
    if (error !== undefined) this.terminalError = error;
    this.connected = false;
    this.generation++;
    this.routes.clear();
    for (const registration of this.registrations) registration.disconnected(error);
  }

  async close(): Promise<void> {
    await Promise.all([...this.registrations].map((registration) => registration.release()));
  }
}

function assertSubscriptionSnapshot(value: unknown): asserts value is { subscriptionId: string } {
  if (
    value &&
    typeof value === "object" &&
    "subscriptionId" in value &&
    typeof value.subscriptionId === "string" &&
    value.subscriptionId
  )
    return;
  throw new Error("The host omitted its subscription ID");
}
