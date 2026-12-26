import type { PluginServerContext } from "@getpaseo/plugin/server";

// A plugin cannot import `@getpaseo/client`, so the event type comes from its own SDK.
type AttentionListener = Parameters<
  PluginServerContext["paseo"]["agents"]["subscribeAttention"]
>[0];
type AttentionEvent = Parameters<AttentionListener>[0];

/** Keeps what an attention listener heard. Runs unchanged in a test and inside a server plugin. */
export function createAttentionLog() {
  const events: AttentionEvent[] = [];
  const waiters = new Set<() => void>();
  return {
    events,
    record(event: AttentionEvent): void {
      events.push(event);
      for (const check of waiters) check();
    },
    /**
     * Resolves once `agentId` has alerted, with every alert heard up to that one. Events arrive in
     * order, so an alert absent from the result was never sent.
     */
    through(agentId: string): Promise<string[]> {
      return new Promise((resolve) => {
        const check = () => {
          const heard = events.map((event) =>
            event.type === "attention" ? event.agentId : event.error,
          );
          const last = heard.indexOf(agentId);
          if (last === -1) return;
          waiters.delete(check);
          resolve(heard.slice(0, last + 1));
        };
        waiters.add(check);
        check();
      });
    },
  };
}
