/**
 * Hands prompt positions between an agent's chat and the web URL. The chat publishes the prompt
 * its URL should name, or null while it follows new output at the end. The URL sync files the
 * prompt a link names as a request, which the chat takes and jumps to once its timeline loads.
 * Both are keyed by agent, so a chat retained behind another tab keeps its place.
 */
export interface PromptLinkStore {
  getShown: (key: string) => number | null;
  setShown: (key: string, seq: number | null) => void;
  getRequest: (key: string) => number | undefined;
  request: (key: string, seq: number) => void;
  takeRequest: (key: string) => number | undefined;
  subscribe: (listener: () => void) => () => void;
}

export function buildPromptLinkKey(serverId: string, agentId: string): string {
  return `${serverId}\u0000${agentId}`;
}

/** The prompt a URL should name for an agent: a link still waiting for its chat, else the chat's. */
export function selectShownPrompt(store: PromptLinkStore, key: string): number | null {
  return store.getRequest(key) ?? store.getShown(key);
}

export function createPromptLinkStore(): PromptLinkStore {
  const shown = new Map<string, number>();
  const requests = new Map<string, number>();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    getShown: (key) => shown.get(key) ?? null,
    setShown: (key, seq) => {
      if ((shown.get(key) ?? null) === seq) return;
      if (seq === null) shown.delete(key);
      else shown.set(key, seq);
      emit();
    },
    getRequest: (key) => requests.get(key),
    request: (key, seq) => {
      if (requests.get(key) === seq) return;
      requests.set(key, seq);
      emit();
    },
    takeRequest: (key) => {
      const seq = requests.get(key);
      if (seq !== undefined) {
        requests.delete(key);
        emit();
      }
      return seq;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const promptLinkStore = createPromptLinkStore();
