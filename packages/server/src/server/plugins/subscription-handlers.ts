import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/index";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import {
  resolveContractPermissions,
  resolveWorkerCallIdentity,
  type PluginProcessMessage,
  type PluginProcessRequest,
} from "./plugin-process-protocol.js";

export type PluginSubscriptionHandler = (
  input: unknown,
  context: PluginSubscriptionContext,
) => unknown;

type CleanupFn = () => unknown;

interface ActiveSubscription {
  controller: AbortController;
  cleanup?: CleanupFn;
}

interface SubscriptionChannel {
  send(message: PluginProcessMessage): void;
  sendAndWait(message: PluginProcessMessage): Promise<void>;
}

type SubscribeRequest = Extract<PluginProcessRequest, { type: "subscribe" }>;

/**
 * The plugin subprocess side of subscriptions: one handler call per subscriber, an abort signal
 * that fires on release, and `push` that validates each event and resolves when it left the
 * process.
 */
export class PluginSubscriptionHandlers {
  private readonly registered = new Map<
    string,
    {
      contract: PluginSubscriptionContract;
      handler: PluginSubscriptionHandler;
      permissions: readonly DaemonPermission[];
    }
  >();
  private readonly active = new Map<string, ActiveSubscription>();
  private readonly pendingSetups = new Set<Promise<void>>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private readonly channel: SubscriptionChannel;

  constructor(channel: SubscriptionChannel) {
    this.channel = channel;
  }

  has(name: string): boolean {
    return this.registered.has(name);
  }

  register(contract: PluginSubscriptionContract, handler: PluginSubscriptionHandler): void {
    const permissions = resolveContractPermissions(contract.name, contract.permissions);
    this.registered.set(contract.name, { contract, handler, permissions });
  }

  catalog(): string[] {
    return [...this.registered.keys()].sort();
  }

  permissionCatalog(): Record<string, readonly DaemonPermission[]> {
    const permissions: Record<string, readonly DaemonPermission[]> = {};
    for (const [name, entry] of this.registered) {
      permissions[name] = entry.permissions;
    }
    return permissions;
  }

  start(message: SubscribeRequest, paseo: PaseoApi): void {
    const { requestId, subscriptionId } = message;
    const registered = this.registered.get(message.method);
    if (!registered) {
      this.channel.send({
        type: "error",
        requestId,
        error: `Unknown subscription: ${message.method}`,
      });
      return;
    }
    const parsed = registered.contract.input.safeParse(message.input);
    if (!parsed.success) {
      this.channel.send({
        type: "error",
        requestId,
        error: `Invalid input for ${message.method}: ${parsed.error.message}`,
      });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let acknowledge = () => {};
    const acknowledged = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const push = async (event: unknown): Promise<void> => {
      if (signal.aborted) return;
      // The receiver parses into the schema's output; sending that output would parse it twice.
      registered.contract.event.parse(event);
      assertPluginWireValue(event, "event");
      // Events pushed while the handler runs follow the acknowledgement.
      await acknowledged;
      if (signal.aborted) return;
      await this.channel.sendAndWait({ type: "subscription.event", subscriptionId, event });
    };
    const active: ActiveSubscription = { controller };
    this.active.set(subscriptionId, active);
    const identity = resolveWorkerCallIdentity(message);
    let result: unknown;
    try {
      result = registered.handler(parsed.data, {
        paseo,
        push,
        signal,
        account: identity.account,
        origin: identity.origin,
      });
    } catch (error) {
      this.active.delete(subscriptionId);
      controller.abort();
      this.channel.send({ type: "error", requestId, error: describeError(error) });
      return;
    }
    if (typeof result === "function") {
      this.adoptOrInvokeCleanup(subscriptionId, active, signal, result as CleanupFn);
    }
    this.channel.send({ type: "result", requestId, output: null });
    acknowledge();
    if (typeof result !== "function" && isPromiseLike(result)) {
      const pendingSetup = Promise.resolve(result)
        .then(
          (resolved) => {
            if (typeof resolved === "function") {
              this.adoptOrInvokeCleanup(subscriptionId, active, signal, resolved as CleanupFn);
            } else {
              this.close(subscriptionId);
            }
            return undefined;
          },
          (error: unknown) => this.close(subscriptionId, describeError(error)),
        )
        .finally(() => {
          this.pendingSetups.delete(pendingSetup);
        });
      this.pendingSetups.add(pendingSetup);
    }
  }

  /** The daemon released the subscription; it needs no closed message back. */
  release(subscriptionId: string): void {
    const active = this.active.get(subscriptionId);
    if (!active) return;
    this.active.delete(subscriptionId);
    const cleanup = active.cleanup;
    active.cleanup = undefined;
    active.controller.abort();
    if (cleanup) this.invokeCleanup(cleanup);
  }

  async releaseAll(): Promise<void> {
    for (const subscriptionId of this.active.keys()) this.release(subscriptionId);
    while (this.pendingSetups.size > 0 || this.pendingCleanups.size > 0) {
      await Promise.all(this.pendingSetups);
      await Promise.all(this.pendingCleanups);
    }
  }

  private adoptOrInvokeCleanup(
    subscriptionId: string,
    active: ActiveSubscription,
    signal: AbortSignal,
    cleanup: CleanupFn,
  ): void {
    if (signal.aborted || this.active.get(subscriptionId) !== active) {
      this.invokeCleanup(cleanup);
      return;
    }
    active.cleanup = cleanup;
  }

  private invokeCleanup(cleanup: CleanupFn): void {
    try {
      const result = cleanup();
      if (isPromiseLike(result)) {
        const pending = Promise.resolve(result)
          .then(
            () => undefined,
            (error: unknown) => {
              console.error("Plugin subscription cleanup failed", error);
            },
          )
          .finally(() => {
            this.pendingCleanups.delete(pending);
          });
        this.pendingCleanups.add(pending);
      }
    } catch (error) {
      console.error("Plugin subscription cleanup failed", error);
    }
  }

  private close(subscriptionId: string, error?: string): void {
    if (!this.active.has(subscriptionId)) return;
    this.release(subscriptionId);
    this.channel.send({
      type: "subscription.closed",
      subscriptionId,
      ...(error === undefined ? {} : { error }),
    });
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
