import { createStore, type StoreApi } from "zustand/vanilla";
import type { LinkPairingScope, PairingResume } from "@/runtime/host-runtime";

export type AddHostMethod = "direct" | "ssh" | "link" | "scan";
/** The one saved host this flow may pair, such as the one that refused this device. */
export type PairingHostScope = Required<LinkPairingScope>;

interface AddHostCallbacks {
  onAdded?: (serverId: string) => void;
  onDismiss?: () => void;
}

/** A flow that starts from nothing, on any step. */
export type AddHostEntry = AddHostCallbacks & { method?: AddHostMethod };

/** Only a link or a scanned code can be restricted to one host, and a resumed link already is. */
export type AddHostOptions = AddHostCallbacks &
  (
    | { method?: AddHostMethod; scope?: never; resume?: never }
    | { method: "link" | "scan"; scope?: PairingHostScope; resume?: never }
    /** Opens on a link that arrived before the flow did. */
    | { method: "link"; resume: PairingResume; scope?: never }
  );

export interface AddHostSession {
  id: number;
  scope?: PairingHostScope;
  resume?: PairingResume;
  /** The flow was opened for one link or host, so leaving a step ends it. */
  isTargeted: boolean;
  step: StoreApi<{ method: AddHostMethod | null }>;
  choose(method: AddHostMethod | null): void;
  close(): void;
  complete(result: { serverId: string }): void;
}

export function createAddHostFlow() {
  const store = createStore<{ session: AddHostSession | null }>(() => ({ session: null }));
  let nextId = 0;
  function createSession(options: AddHostOptions) {
    const step = createStore<{ method: AddHostMethod | null }>(() => ({
      method: options.method ?? null,
    }));
    const session = {
      id: ++nextId,
      scope: options.scope,
      resume: options.resume,
      isTargeted: options.scope !== undefined || options.resume !== undefined,
      step,
      choose(method: AddHostMethod | null) {
        // A restriction holds only on the step that enforces it, so a targeted flow stays there.
        if (session.isTargeted) return;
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
    };
    return session;
  }
  return {
    store,
    open(options: AddHostOptions = {}) {
      store.setState({ session: createSession(options) });
    },
    /** Ends whatever flow is showing, as when the app has moved on to another host. */
    close() {
      store.getState().session?.close();
    },
  };
}
