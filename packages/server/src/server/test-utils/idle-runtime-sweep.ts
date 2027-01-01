import type { Logger } from "pino";

import { createIdleRuntimeCleanup } from "../agent/idle-runtime-cleanup/index.js";
import type { AgentManager } from "../agent/agent-manager.js";

/** What one sweep reports: the runtimes it collected and the ones whose sweep failed. */
export type IdleRuntimeSweep = Awaited<ReturnType<typeof createIdleRuntimeCleanup>["sweep"]>;

/**
 * Sweeps a manager's runtimes the way the daemon's idle runtime cleanup does, with the idle
 * clock advanced past the collection hour on each sweep. Pass `isProtected` the way bootstrap
 * wires it when a test exercises pending-message protection.
 */
export function createIdleRuntimeSweep(
  manager: Pick<AgentManager, "getRuntimeCleanupCandidates">,
  logger: Pick<Logger, "debug" | "info" | "warn">,
  options: { isProtected?: (agentId: string) => boolean } = {},
) {
  let now = Date.now();
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    logger,
    now: () => now,
    isProtected: options.isProtected ?? (() => false),
    schedule: () => () => {},
  });
  return {
    sweep(): Promise<IdleRuntimeSweep> {
      now = Date.now() + 61 * 60_000;
      return cleanup.sweep();
    },
    close(): Promise<void> {
      return cleanup.close();
    },
  };
}
