import { AuthenticationError } from "@getpaseo/plugin/server/authentication";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AuthSourceSchema, AuthStatusSchema, AuthProblemSchema } from "@getpaseo/protocol/messages";
import type { AuthenticationSource, PluginAuthentication } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  PluginProcessMessage,
  PluginProcessRequest,
} from "../../plugins/plugin-process-protocol.js";

export function createAuthenticationWorker(channel: { send(message: PluginProcessMessage): void }) {
  const mutations = new Set<Promise<unknown>>();
  const sources = new Map<string, AuthenticationSource<JsonValue>>();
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
    const metadata = AuthSourceSchema.omit({ status: true }).parse({
      ...source,
      credentialType: source.credential.id,
      supportsRevoke: !!source.revoke,
    });
    if (sources.has(metadata.id))
      throw new Error(`Duplicate authentication source: ${metadata.id}`);
    if (
      !source.credential.schema ||
      ![source.status, source.authenticate, source.acquire, source.disconnect].every(
        (fn) => typeof fn === "function",
      )
    )
      throw new Error("Invalid authentication source");
    sources.set(metadata.id, source);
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
    const source = sources.get(message.sourceId);
    if (!source) throw new Error("Authentication source unavailable");
    const controller = new AbortController();
    controllers.set(message.requestId, controller);
    const context = { signal: controller.signal };
    try {
      if (message.operation === "status")
        return AuthStatusSchema.parse(await source.status(context));
      if (message.operation === "acquire") {
        const { forceRefresh } = z.object({ forceRefresh: z.boolean() }).parse(message.input);
        const result = await source.acquire({ ...context, forceRefresh });
        if (result.status !== "available") return AuthProblemSchema.parse(result);
        try {
          const value = z.json().parse(await source.credential.schema.parseAsync(result.value));
          return { ...result, value };
        } catch {
          throw new Error("Credential schema mismatch");
        }
      }
      if (message.operation === "disconnect") {
        await source.disconnect(context);
        return null;
      }
      if (message.operation === "revoke") {
        if (!source.revoke) throw new Error("Revocation unavailable");
        await source.revoke(context);
        return null;
      }
      const { attemptId, methodId } = z
        .object({ attemptId: z.string(), methodId: z.string() })
        .parse(message.input);
      attempts.set(attemptId, controller);
      let committed = false;
      try {
        await source.authenticate(methodId, {
          ...context,
          publish(step) {
            controller.signal.throwIfAborted();
            void request("publish", { attemptId, step }, controller.signal).catch(() =>
              controller.abort(),
            );
          },
          async requestInput(step) {
            controller.signal.throwIfAborted();
            return z.string().parse(await request("input", { attemptId, step }, controller.signal));
          },
          async commit(save) {
            controller.signal.throwIfAborted();
            await request("commit", { attemptId }, controller.signal);
            // The host admitted finalization; do not abort the save after admission.
            await save();
            await request("saved", { attemptId });
            committed = true;
          },
        });
        if (!committed) throw new Error("Authentication did not save");
        return null;
      } catch (error) {
        if (error instanceof AuthenticationError)
          return { failure: z.string().min(1).max(1024).parse(error.message) };
        throw error;
      } finally {
        attempts.delete(attemptId);
      }
    } finally {
      controllers.delete(message.requestId);
    }
  }
  return {
    register,
    authentication,
    catalog: () =>
      [...sources.values()].map((source) => ({
        id: source.id,
        label: source.label,
        icon: source.icon,
        credentialType: source.credential.id,
        methods: [...source.methods],
        supportsRevoke: !!source.revoke,
      })),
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
