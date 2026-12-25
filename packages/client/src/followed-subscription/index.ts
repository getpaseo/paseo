import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { OwnedResource, OwnedSubscription } from "../connection/index.js";

/** Call it to stop. `ready` resolves once events are being delivered. */
export type FollowedSubscription = (() => void) & {
  readonly ready: Promise<void>;
  release(): Promise<void>;
};

/** What one domain calls each thing that happens to its subscription. */
export interface FollowedEvents<State, Event> {
  /** The event for delivery resuming after a reconnect, or null when there is none. */
  restored(snapshot: State & { subscriptionId: string }): Event | null;
  /** The event for a host message, or null when this subscription ignores it. */
  update(message: SessionOutboundMessage): Event | null;
  failed(error: string): Event;
  /** True when nothing follows this event, so the subscription releases itself. */
  ends?(event: Event): boolean;
}

/**
 * Delivers an owned observation to one handler. A failure or a final event is delivered, then the
 * handle releases itself. Nothing is delivered after release, and aborting `signal` releases.
 */
export function followSubscription<State, Event>(input: {
  observation: OwnedSubscription<State>;
  events: FollowedEvents<State, Event>;
  handler: (event: Event) => void;
  reportError: (error: unknown) => void;
  signal?: AbortSignal;
}): OwnedResource<FollowedSubscription> {
  const { observation, events, handler, reportError, signal } = input;
  let established = false;
  let released = false;
  const release = () => {
    released = true;
    return observation.release();
  };
  const stop = () => {
    void release().catch(reportError);
  };
  const notify = (event: Event | null) => {
    if (released || event === null) return;
    try {
      handler(event);
    } catch (error) {
      reportError(error);
    }
    if (events.ends?.(event)) stop();
  };
  const fail = (error: unknown) => {
    notify(events.failed(error instanceof Error ? error.message : String(error)));
    stop();
  };
  const subscription: FollowedSubscription = Object.assign(stop, {
    ready: observation.ready.then(() => undefined),
    release,
  });
  observation.subscribe({
    snapshot: (snapshot) => {
      if (established) notify(events.restored(snapshot));
      established = true;
    },
    update: (message) => notify(events.update(message)),
    error: fail,
  });
  void subscription.ready.catch(fail);
  signal?.addEventListener("abort", stop, { once: true });
  void observation.closed.then(() => signal?.removeEventListener("abort", stop));
  return { handle: subscription, release, closed: observation.closed };
}
