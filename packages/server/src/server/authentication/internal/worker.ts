import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthProblemSchema } from "@getpaseo/protocol/messages";
import type { AuthenticationSource, PluginAuthentication } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  PluginAuthenticationSourceMetadata,
  PluginProcessMessage,
  PluginProcessRequest,
} from "../../plugins/plugin-process-protocol.js";
import {
  executeAuthenticationSourceOperation,
  validateAuthenticationSource,
} from "./source-adapter.js";

export function createAuthenticationWorker(channel: { send(message: PluginProcessMessage): void }) {
  const mutations = new Set<Promise<unknown>>();
  const sources = new Map<
    string,
    { source: AuthenticationSource<JsonValue>; metadata: PluginAuthenticationSourceMetadata }
  >();
  const pending = new Map<string, { resolve(output: unknown): void; reject(error: Error): void }>();
  const controllers = new Map<string, AbortController>();
  const attempts = new Map<string, AbortController>();
  const listeners = new Map<string, Set<() => void>>();
  let closed = false;

  function request(
    operation: Extract<PluginProcessMessage, { type: "auth.request" }>["operation"],
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (closed) return Promise.reject(new Error("Authentication worker stopped"));
    signal?.throwIfAborted();
    const requestId = randomUUID();
    const abort = () => {
      pending.get(requestId)?.reject(new Error("Authentication request aborted"));
      pending.delete(requestId);
      channel.send({ type: "auth.abort", requestId });
    };
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      channel.send({ type: "auth.request", requestId, operation, input });
      signal?.addEventListener("abort", abort, { once: true });
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  function register<T extends JsonValue>(source: AuthenticationSource<T>): { changed(): void } {
    const validated = validateAuthenticationSource(source);
    if (sources.has(validated.metadata.id))
      throw new Error(`Duplicate authentication source: ${validated.metadata.id}`);
    sources.set(validated.metadata.id, {
      source: source as AuthenticationSource<JsonValue>,
      metadata: {
        ...validated.metadata,
        ...(validated.credentialBindingKey !== undefined
          ? { credentialBindingKey: validated.credentialBindingKey }
          : {}),
      },
    });
    return {
      changed() {
        void request("changed", { sourceId: source.id }).catch(() => {});
      },
    };
  }

  const authentication: PluginAuthentication = {
    async acquire({ sourceId, credential, forceRefresh = false, signal }) {
      const raw = await request(
        "acquire",
        { sourceId, credentialType: credential.id, forceRefresh },
        signal,
      );
      const result = z
        .discriminatedUnion("status", [
          z.object({
            status: z.literal("available"),
            value: z.json(),
            expiresAt: z.iso.datetime().optional(),
          }),
          ...AuthProblemSchema.options,
        ])
        .parse(raw);
      if (result.status !== "available") return result;
      // Keep schemas local to each worker. A consumer rejects accidental same-ID format drift.
      try {
        return { ...result, value: await credential.schema.parseAsync(result.value) };
      } catch {
        throw new Error("Credential schema mismatch");
      }
    },
    onChanged(sourceId, listener) {
      let current = listeners.get(sourceId);
      if (!current) listeners.set(sourceId, (current = new Set()));
      current.add(listener);
      return () => {
        current.delete(listener);
        if (!current.size) listeners.delete(sourceId);
      };
    },
  };

  async function call(
    message: Extract<PluginProcessRequest, { type: "auth.call" }>,
  ): Promise<unknown> {
    const registered = sources.get(message.sourceId);
    if (!registered) throw new Error("Authentication source unavailable");
    const controller = new AbortController();
    controllers.set(message.requestId, controller);
    let attemptId: string | undefined;
    if (message.operation === "authenticate") {
      attemptId = z.object({ attemptId: z.string() }).parse(message.input).attemptId;
      attempts.set(attemptId, controller);
    }
    try {
      return await executeAuthenticationSourceOperation({
        source: registered.source,
        operation: message.operation,
        input: message.input,
        signal: controller.signal,
        flowCallbacks: {
          publish(id, step) {
            void request("publish", { attemptId: id, step }, controller.signal).catch(() =>
              controller.abort(),
            );
          },
          async requestInput(id, step) {
            return z
              .string()
              .parse(await request("input", { attemptId: id, step }, controller.signal));
          },
          async admitCommit(id) {
            await request("commit", { attemptId: id }, controller.signal);
          },
          async saved(id) {
            await request("saved", { attemptId: id });
          },
        },
      });
    } finally {
      if (attemptId !== undefined) attempts.delete(attemptId);
      controllers.delete(message.requestId);
    }
  }

  return {
    register,
    authentication,
    catalog: (): PluginAuthenticationSourceMetadata[] => {
      const result: PluginAuthenticationSourceMetadata[] = [];
      for (const { metadata } of sources.values()) {
        result.push({
          ...metadata,
          methods: [...metadata.methods],
        });
      }
      return result;
    },
    receive(
      message: PluginProcessRequest,
    ): message is Extract<PluginProcessRequest, { type: `auth.${string}` }> {
      if (message.type === "auth.response") {
        const waiter = pending.get(message.requestId);
        pending.delete(message.requestId);
        if (message.error) waiter?.reject(new Error(message.error));
        else waiter?.resolve(message.output);
        return true;
      }
      if (message.type === "auth.cancel") {
        controllers.get(message.requestId)?.abort();
        attempts.get(message.requestId)?.abort();
        return true;
      }
      if (message.type === "auth.changed") {
        for (const listener of listeners.get(message.sourceId) ?? []) {
          try {
            listener();
          } catch {
            /* A listener cannot break IPC delivery. */
          }
        }
        return true;
      }
      if (message.type !== "auth.call") return false;
      if (closed) {
        channel.send({
          type: "error",
          requestId: message.requestId,
          error: "Authentication worker stopped",
        });
        return true;
      }
      const operation = call(message);
      if (["authenticate", "disconnect", "revoke"].includes(message.operation))
        mutations.add(operation);
      void operation
        .then(
          (output) => channel.send({ type: "result", requestId: message.requestId, output }),
          () =>
            channel.send({
              type: "error",
              requestId: message.requestId,
              error: "Authentication source operation failed",
            }),
        )
        .finally(() => mutations.delete(operation));
      return true;
    },
    async close() {
      closed = true;
      for (const controller of controllers.values()) controller.abort();
      for (const waiter of pending.values())
        waiter.reject(new Error("Authentication worker stopped"));
      pending.clear();
      listeners.clear();
      await Promise.allSettled(mutations);
    },
  };
}
