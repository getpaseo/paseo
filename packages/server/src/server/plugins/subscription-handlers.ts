import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { assertPluginWireValue } from "@getpaseo/protocol/binary-frames/index";
import { EMPTY_PLUGIN_ORIGIN, SYSTEM_PLUGIN_ACCOUNT } from "./access-audit.js";
import {
  normalizeContractPermissions,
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
  dispose?: () => Promise<void>;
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
    { contract: PluginSubscriptionContract; handler: PluginSubscriptionHandler }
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
    this.registered.set(contract.name, { contract, handler });
  }

  catalog(): string[] {
    return [...this.registered.keys()].sort();
  }

  permissionsCatalog(): Record<string, DaemonPermission[]> {
    const entries: Record<string, DaemonPermission[]> = {};
    for (const [name, { contract }] of this.registered) {
      entries[name] = normalizeContractPermissions(contract.permissions);
    }
    return entries;
  }

  start(
    message: SubscribeRequest,
    paseo: PaseoApi | (() => Promise<{ paseo: PaseoApi; dispose: () => Promise<void> }>),
    options?: { dispose?: () => Promise<void> },
  ): void {
    const { requestId, subscriptionId } = message;
    const registered = this.registered.get(message.method);
    if (!registered) {
      this.disposeSubscription(options?.dispose);
      this.channel.send({
        type: "error",
        requestId,
        error: `Unknown subscription: ${message.method}`,
      });
      return;
    }
    const parsed = registered.contract.input.safeParse(message.input);
    if (!parsed.success) {
      this.disposeSubscription(options?.dispose);
      this.channel.send({
        type: "error",
        requestId,
        error: `Invalid input for ${message.method}: ${parsed.error.message}`,
      });
      return;
    }
    const controller = new AbortController();
    const active: ActiveSubscription = { controller, dispose: options?.dispose };
    this.active.set(subscriptionId, active);
    if (typeof paseo !== "function") {
      this.runRegistered(message, registered, parsed.data, active, paseo);
      return;
    }
    const opening = paseo()
      .then(
        (scoped) => {
          if (controller.signal.aborted || this.active.get(subscriptionId) !== active) {
            this.disposeSubscription(scoped.dispose);
            return undefined;
          }
          active.dispose = scoped.dispose;
          this.runRegistered(message, registered, parsed.data, active, scoped.paseo);
          return undefined;
        },
        (error: unknown) => {
          if (controller.signal.aborted || this.active.get(subscriptionId) !== active) {
            return undefined;
          }
          this.active.delete(subscriptionId);
          controller.abort();
          this.channel.send({ type: "error", requestId, error: describeError(error) });
          return undefined;
        },
      )
      .finally(() => {
        this.pendingSetups.delete(opening);
      });
    this.pendingSetups.add(opening);
  }

  private runRegistered(
    message: SubscribeRequest,
    registered: {
      contract: PluginSubscriptionContract;
      handler: PluginSubscriptionHandler;
    },
    input: unknown,
    active: ActiveSubscription,
    paseo: PaseoApi,
  ): void {
    const { requestId, subscriptionId } = message;
    const { controller } = active;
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
    let result: unknown;
    try {
      result = registered.handler(input, {
        paseo,
        account: message.account ?? SYSTEM_PLUGIN_ACCOUNT,
        origin: message.origin ?? EMPTY_PLUGIN_ORIGIN,
        push,
        signal,
      });
    } catch (error) {
      this.active.delete(subscriptionId);
      controller.abort();
      this.disposeSubscription(active.dispose);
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
    const dispose = active.dispose;
    active.cleanup = undefined;
    active.dispose = undefined;
    active.controller.abort();
    if (cleanup) {
      this.invokeCleanup(cleanup, dispose);
    } else {
      this.disposeSubscription(dispose);
    }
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

  private invokeCleanup(cleanup: CleanupFn, dispose?: () => Promise<void>): void {
    try {
      const result = cleanup();
      if (isPromiseLike(result)) {
        this.trackPending(Promise.resolve(result), () => this.disposeSubscription(dispose));
        return;
      }
    } catch (error) {
      console.error("Plugin subscription cleanup failed", error);
    }
    this.disposeSubscription(dispose);
  }

  private disposeSubscription(dispose?: () => Promise<void>): void {
    if (!dispose) return;
    this.trackPending(Promise.resolve().then(dispose));
  }

  private trackPending(promise: Promise<unknown>, after?: () => void): void {
    const pending = promise
      .then(
        () => undefined,
        (error: unknown) => {
          console.error("Plugin subscription cleanup failed", error);
        },
      )
      .finally(() => {
        after?.();
        this.pendingCleanups.delete(pending);
      });
    this.pendingCleanups.add(pending);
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
