import { createStore, type StoreApi } from "zustand/vanilla";
import type { LinkPairing } from "@/runtime/host-runtime";
import { openPairLink, type PairLink } from "./pair-link-model";

export type AddHostMethod = "direct" | "ssh" | "link" | "scan";
export interface AddHostOptions {
  method?: AddHostMethod;
  /** A link the app was opened with. The session starts on the pairing sheet, already pairing it. */
  openedLink?: string;
  onAdded?: (serverId: string) => void;
  onDismiss?: () => void;
}

/** Where the session is: the method list, or one method's sheet. */
export type AddHostStep =
  | { method: "link"; pairLink: PairLink }
  | { method: Exclude<AddHostMethod, "link"> | null };

export interface AddHostSession {
  id: number;
  step: StoreApi<AddHostStep>;
  choose(method: AddHostMethod | null): void;
  /** Leaves a method for the list. An opened link came from no list, so this closes. */
  back(): void;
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
    const step = createStore<AddHostStep>(() => ({ method: null }));
    let running: AbortController | null = null;
    let ended = false;
    const session: AddHostSession = {
      id: ++nextId,
      step,
      choose(method: AddHostMethod | null) {
        step.setState(stepFor(method), true);
      },
      back() {
        if (openedLink !== undefined) session.close();
        else session.choose(null);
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
    function pairingSheet(link?: string): AddHostStep {
      const pairLink = openPairLink({
        pairing: deps.beginLinkPairing(),
        attempt: session.attempt,
        openedLink: link,
        onConnected: (serverId) => session.complete({ serverId }),
        onDeclined: session.close,
      });
      return { method: "link", pairLink };
    }
    function stepFor(method: AddHostMethod | null): AddHostStep {
      return method === "link" ? pairingSheet() : { method };
    }
    // Every way a session ends takes it out of the store.
    const unsubscribe = store.subscribe((state) => {
      if (state.session === session) return;
      unsubscribe();
      ended = true;
      running?.abort();
    });
    step.setState(openedLink ? pairingSheet(openedLink) : stepFor(options.method ?? null), true);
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
