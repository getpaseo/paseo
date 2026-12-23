import { createStore, type StoreApi } from "zustand/vanilla";
import type { LinkPairing, PairingOutcome } from "@/runtime/host-runtime";

export type AddHostMethod = "direct" | "ssh" | "link" | "scan";
export interface AddHostOptions {
  method?: AddHostMethod;
  /** A link the app was opened with. The session starts on the pairing sheet, already pairing it. */
  openedLink?: string;
  onAdded?: (serverId: string) => void;
  onDismiss?: () => void;
}

/** The session's attempt at its opened link. A password retry continues `pairing`. */
export interface OpenedLinkPairing {
  link: string;
  pairing: LinkPairing;
  outcome: Promise<PairingOutcome>;
}

export interface AddHostSession {
  id: number;
  opened: OpenedLinkPairing | null;
  step: StoreApi<{ method: AddHostMethod | null }>;
  choose(method: AddHostMethod | null): void;
  close(): void;
  complete(result: { serverId: string }): void;
  /**
   * Runs one pairing attempt. Its signal aborts when the session starts another attempt, closes,
   * completes or is replaced. A session that is over hands out an aborted signal.
   */
  attempt<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export function createAddHostFlow(deps: { beginLinkPairing: () => LinkPairing }) {
  const store = createStore<{ session: AddHostSession | null }>(() => ({ session: null }));
  let nextId = 0;
  function createSession(options: AddHostOptions) {
    const { openedLink } = options;
    const step = createStore<{ method: AddHostMethod | null }>(() => ({
      method: openedLink ? "link" : (options.method ?? null),
    }));
    let running: AbortController | null = null;
    let ended = false;
    const session: AddHostSession = {
      id: ++nextId,
      opened: null,
      step,
      choose(method: AddHostMethod | null) {
        step.setState({ method });
      },
      close() {
        if (store.getState().session !== session) return;
        store.setState({ session: null });
        options.onDismiss?.();
      },
      complete({ serverId }: { serverId: string }) {
        if (store.getState().session !== session) return;
        store.setState({ session: null });
        options.onAdded?.(serverId);
      },
      attempt<T>(run: (signal: AbortSignal) => Promise<T>) {
        running?.abort();
        running = new AbortController();
        if (ended) running.abort();
        return run(running.signal);
      },
    };
    // Every way a session ends takes it out of the store.
    const unsubscribe = store.subscribe((state) => {
      if (state.session === session) return;
      unsubscribe();
      ended = true;
      running?.abort();
    });
    if (openedLink) {
      const pairing = deps.beginLinkPairing();
      const outcome = session.attempt((signal) => pairing.submitExternal(openedLink, signal));
      session.opened = { link: openedLink, pairing, outcome };
    }
    return session;
  }
  return {
    store,
    open(options: AddHostOptions = {}) {
      store.setState({ session: createSession(options) });
    },
    /** Ends the session without telling its consumer, for when the flow itself goes away. */
    dispose() {
      store.setState({ session: null });
    },
  };
}
