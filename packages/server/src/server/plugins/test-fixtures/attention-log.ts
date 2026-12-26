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
     * Resolves once `agentId` has alerted, with every agent heard up to that one. Events arrive in
     * order, so an alert absent from the result was never sent. Rejects on an error event, after
     * which no alert can arrive.
     */
    through(agentId: string): Promise<string[]> {
      return new Promise((resolve, reject) => {
        const check = () => {
          const failure = events.find((event) => event.type === "error");
          const last = events.findIndex(
            (event) => event.type === "attention" && event.agentId === agentId,
          );
          if (!failure && last === -1) return;
          waiters.delete(check);
          if (failure) reject(new Error(failure.error));
          else {
            const heard = events.slice(0, last + 1);
            resolve(heard.flatMap((event) => (event.type === "attention" ? [event.agentId] : [])));
          }
        };
        waiters.add(check);
        check();
      });
    },
  };
}
