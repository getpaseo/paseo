import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthenticationService } from "../index.js";
import type {
  PluginAuthenticationSourceMetadata,
  PluginProcessMessage,
  PluginProcessRequest,
} from "../../plugins/plugin-process-protocol.js";

type SourceCall = Extract<PluginProcessRequest, { type: "auth.call" }>;
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

/** One private worker connection. Owns authentication IPC and its actual operation lifetimes. */
export function createAuthenticationPluginBridge(
  host: AuthenticationService,
  channel: { pluginId: string; send(message: PluginProcessRequest): Promise<void> },
) {
  const pending = new Map<string, Pending>();
  const requests = new Map<string, AbortController>();
  let sources: readonly PluginAuthenticationSourceMetadata[] = [];
  let closed = false;
  let withdrawn = false;
  const deliver = (message: PluginProcessRequest) => channel.send(message).catch(() => {});
  const unsubscribe = host.subscribe((sourceId) => {
    void deliver({ type: "auth.changed", sourceId });
  });

  function call({
    operation,
    sourceId,
    input,
    signal,
  }: {
    operation: SourceCall["operation"];
    sourceId: string;
    input: unknown;
    signal: AbortSignal;
  }): Promise<unknown> {
    if (closed) return Promise.reject(new Error("Authentication worker stopped"));
    signal.throwIfAborted();
    const requestId = randomUUID();
    const abort = () => {
      if (operation === "status" || operation === "acquire") {
        pending.get(requestId)?.reject(new Error("Authentication operation aborted"));
        pending.delete(requestId);
      }
      void deliver({ type: "auth.cancel", requestId });
    };
    // An admitted save or disconnect/revoke remains a writer until its real worker response.
    // A request deadline or AbortSignal cannot establish that an atomic write stopped.
    const timeout =
      operation === "status" || operation === "acquire" ? setTimeout(abort, 30_000) : undefined;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      signal.addEventListener("abort", abort, { once: true });
      void channel.send({ type: "auth.call", requestId, sourceId, operation, input }).catch(() => {
        pending.delete(requestId);
        reject(new Error("Authentication worker unavailable"));
      });
    }).finally(() => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    });
  }
  async function dispatch(
    message: Extract<PluginProcessMessage, { type: "auth.request" }>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (message.operation === "acquire")
      return host.acquire({
        pluginId: channel.pluginId,
        request: z
          .object({ sourceId: z.string(), credentialType: z.string(), forceRefresh: z.boolean() })
          .parse(message.input),
        signal,
      });
    if (message.operation === "changed") {
      const { sourceId } = z.object({ sourceId: z.string() }).parse(message.input);
      if (!sources.some((source) => source.id === sourceId)) throw new Error("Unknown source");
      host.changed(sourceId);
      return null;
    }
    const { attemptId, step } = z
      .object({ attemptId: z.string(), step: z.unknown().optional() })
      .parse(message.input);
    switch (message.operation) {
      case "publish":
        host.publish({ pluginId: channel.pluginId, id: attemptId, raw: step });
        return null;
      case "input":
        return host.requestInput({ pluginId: channel.pluginId, id: attemptId, raw: step });
      case "commit":
        host.admitCommit({ pluginId: channel.pluginId, id: attemptId });
        return null;
      case "saved":
        host.saved({ pluginId: channel.pluginId, id: attemptId });
        return null;
    }
  }
  function withdraw(): void {
    if (withdrawn) return;
    withdrawn = true;
    unsubscribe();
    host.unregisterPlugin(channel.pluginId);
    for (const controller of requests.values()) controller.abort();
  }
  return {
    withdraw,
    publish(metadata: readonly PluginAuthenticationSourceMetadata[]) {
      if (withdrawn) throw new Error("Authentication worker stopped");
      sources = metadata;
      try {
        for (const source of sources) {
          const { credentialBindingKey, ...wireMetadata } = source;
          host.register({
            metadata: wireMetadata,
            credentialBindingKey,
            port: {
              call: ({ operation, input, signal }) =>
                call({ operation, sourceId: source.id, input, signal }),
              cancel: (attemptId) => {
                void deliver({ type: "auth.cancel", requestId: attemptId });
              },
            },
            pluginId: channel.pluginId,
          });
        }
      } catch (error) {
        host.unregisterPlugin(channel.pluginId);
        throw error;
      }
    },
    receive(message: PluginProcessMessage): boolean {
      if (message.type === "result" || message.type === "error") {
        const waiter = pending.get(message.requestId);
        if (!waiter) return false;
        pending.delete(message.requestId);
        if (message.type === "result") waiter.resolve(message.output);
        else waiter.reject(new Error("Authentication source operation failed"));
        return true;
      }
      if (message.type === "auth.abort") {
        requests.get(message.requestId)?.abort();
        return true;
      }
      if (message.type !== "auth.request") return false;
      if (closed) return true;
      const controller = new AbortController();
      requests.set(message.requestId, controller);
      void dispatch(message, controller.signal)
        .then(
          (output) => deliver({ type: "auth.response", requestId: message.requestId, output }),
          () =>
            deliver({
              type: "auth.response",
              requestId: message.requestId,
              error: "Authentication request failed",
            }),
        )
        .finally(() => requests.delete(message.requestId));
      return true;
    },
    close() {
      if (closed) return;
      closed = true;
      withdraw();
      for (const waiter of pending.values())
        waiter.reject(new Error("Authentication worker stopped"));
      requests.clear();
      pending.clear();
    },
  };
}
