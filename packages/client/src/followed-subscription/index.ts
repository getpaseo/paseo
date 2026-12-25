import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { OwnedSubscription } from "../connection/index.js";

/** Call it to stop. `ready` resolves once events are being delivered. */
export type FollowedSubscription = (() => void) & {
  readonly ready: Promise<void>;
  release(): Promise<void>;
};

/** What one domain calls each thing that happens to its subscription. */
export interface FollowedEvents<State, Event> {
  /** Delivery resumed after a reconnect. */
  restored(snapshot: State & { subscriptionId: string }): Event;
  /** The event for a host message, or null when this subscription ignores it. */
  update(message: SessionOutboundMessage): Event | null;
  failed(error: string): Event;
}

/**
 * Delivers an owned observation to one handler. A failure is delivered, then the handle releases
 * itself. Nothing is delivered after release.
 */
export function followSubscription<State, Event>(input: {
  observation: OwnedSubscription<State>;
  events: FollowedEvents<State, Event>;
  handler: (event: Event) => void;
  reportError: (error: unknown) => void;
}): FollowedSubscription {
  const { observation, events, handler, reportError } = input;
  let established = false;
  let released = false;
  const notify = (event: Event) => {
    if (released) return;
    try {
      handler(event);
    } catch (error) {
      reportError(error);
    }
  };
  const release = () => {
    released = true;
    return observation.release();
  };
  const stop = () => {
    // Use the public release entry point so the owning API also forgets this handle.
    void subscription.release().catch(reportError);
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
    update: (message) => {
      const event = events.update(message);
      if (event !== null) notify(event);
    },
    error: fail,
  });
  void subscription.ready.catch(fail);
  return subscription;
}
