import { setTimeout as delay } from "node:timers/promises";
import { raceProviderRefreshAbort } from "../../../provider-refresh-deadline.js";
import { createLinkedAbort } from "./abort-scope.js";
import type { V2Api } from "./api.js";

interface ReadinessInput {
  client: Pick<V2Api, "plugin">;
  location: { directory: string };
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class OpenCodeLocationReadyTimeoutError extends Error {
  constructor(
    readonly directory: string,
    readonly waitedMs: number,
  ) {
    super(`OpenCode location ${directory} did not activate within ${waitedMs}ms`);
    this.name = "OpenCodeLocationReadyTimeoutError";
  }
}

export function waitForLocationReady(input: ReadinessInput): Promise<void> {
  return waitForPlugins({ ...input, requireBridge: false });
}

export function awaitPaseoPlugin(input: ReadinessInput): Promise<void> {
  return waitForPlugins({ ...input, requireBridge: true });
}

// A cold location exposes an empty inventory before its config plugins register
// commands and skills. Bound both the inventory request and the polling loop.
interface PluginReadinessInput extends ReadinessInput {
  requireBridge: boolean;
}
async function waitForPlugins(input: PluginReadinessInput): Promise<void> {
  const { client, location, signal, requireBridge, timeoutMs = 30_000 } = input;
  signal?.throwIfAborted();
  const lifetime = createLinkedAbort([signal], timeoutMs);
  try {
    while (true) {
      const request = createLinkedAbort([lifetime.signal], 5_000);
      try {
        const plugins = await raceProviderRefreshAbort(
          request.signal,
          client.plugin.list({ location }, { signal: request.signal }),
        );
        if (!requireBridge && plugins.data.length > 0) return;
        const bridge = plugins.data.find((plugin) => plugin.id === "paseo");
        if (requireBridge && bridge?.state.status === "active") return;
        if (requireBridge && bridge?.state.status === "failed")
          throw new Error(`OpenCode Paseo tool bridge plugin failed: ${bridge.state.error}`);
      } catch (error) {
        lifetime.signal.throwIfAborted();
        if (!request.timedOut()) throw error;
      } finally {
        request.dispose();
      }
      await delay(50, undefined, { signal: lifetime.signal });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (lifetime.timedOut())
      throw new OpenCodeLocationReadyTimeoutError(location.directory, timeoutMs);
    throw error;
  } finally {
    lifetime.dispose();
  }
}
