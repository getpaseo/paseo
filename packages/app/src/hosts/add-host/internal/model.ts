import { createStore, type StoreApi } from "zustand/vanilla";
import type { PairingResume } from "@/runtime/host-runtime";

export type AddHostMethod = "direct" | "ssh" | "link" | "scan";
/** The one saved host this flow may pair, such as the one that refused this device. */
export interface PairingHostScope {
  expectedServerId: string;
  hostLabel: string;
}
export interface AddHostOptions {
  method?: AddHostMethod;
  scope?: PairingHostScope;
  /** A link that arrived before the flow opened. */
  resume?: PairingResume;
  onAdded?: (serverId: string) => void;
  onDismiss?: () => void;
}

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
