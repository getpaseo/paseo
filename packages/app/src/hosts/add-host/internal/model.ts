import { createStore, type StoreApi } from "zustand/vanilla";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import type { LinkPairing } from "@/runtime/host-runtime";
import { openPairLink, type PairLink } from "./pair-link-model";

export type AddHostMethod = "direct" | "ssh" | "link" | "scan";

/**
 * Which methods the list offers. `"manual"` is the ones the user types or pastes, for a surface
 * that already offers the QR scanner beside it.
 */
export type AddHostMenu = "all" | "manual";

/** The methods that depend on where the app runs. Direct connections and links work everywhere. */
export interface AddHostCapabilities {
  scan: boolean;
  ssh: boolean;
}

export function addHostMenuMethods(
  menu: AddHostMenu,
  capabilities: AddHostCapabilities,
): AddHostMethod[] {
  const methods: AddHostMethod[] = ["direct"];
  if (menu === "all" && capabilities.ssh) methods.push("ssh");
  if (menu === "all" && capabilities.scan) methods.push("scan");
  methods.push("link");
  return methods;
}

export interface AddHostOptions {
  /** Opens this method. Without one the flow opens on the list of methods. */
  method?: AddHostMethod;
  /** A link the app was opened with. The session starts on the pairing sheet, already pairing it. */
  openedLink?: string;
  /** The list the flow opens on and returns to. Defaults to every method. */
  menu?: AddHostMenu;
  onAdded?: (serverId: string) => void;
  onDismiss?: () => void;
}

/** Where the session is: the method list, or one method's sheet. */
export type AddHostStep =
  | { method: "link"; pairLink: PairLink }
  | { method: Exclude<AddHostMethod, "link"> | null };

export interface AddHostSession {
  id: number;
  menu: AddHostMenu;
  step: StoreApi<AddHostStep>;
  choose(method: AddHostMethod | null): void;
  /**
   * Takes what the camera read. A pairing link moves a scanning session to the pairing sheet;
   * any other code, or a later frame of the same one, does nothing.
   */
  scan(data: string): void;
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
      menu: options.menu ?? "all",
      step,
      choose(method: AddHostMethod | null) {
        step.setState(stepFor(method), true);
      },
      scan(data) {
        if (step.getState().method !== "scan") return;
        const link = data.trim();
        if (!isImportableConnectionLink(link)) return;
        step.setState(pairingSheet(link), true);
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
    function pairingSheet(externalLink?: string): AddHostStep {
      const pairLink = openPairLink({
        pairing: deps.beginLinkPairing(),
        attempt: session.attempt,
        externalLink,
        onConnected: (serverId) => session.complete({ serverId }),
        onDeclined: session.back,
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
      store.getState().session?.close();
      const session = createSession(options);
      store.setState({ session });
      return session.close;
    },
    /** Ends the session without telling its consumer, for when the flow itself goes away. */
    dispose() {
      store.setState({ session: null });
    },
  };
}
