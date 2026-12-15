import type { Logger } from "pino";

import {
  ProviderSnapshotManager,
  type ProviderSnapshotManagerOptions,
} from "./provider-snapshot-manager.js";
import type { PaseoToolCatalog } from "./tools/types.js";

export interface AgentProviderRuntime {
  snapshotManager: ProviderSnapshotManager;
  setPaseoToolCatalogFactory(factory: (() => Pick<PaseoToolCatalog, "tools">) | null): void;
  shutdown(): Promise<void>;
}

interface CreateAgentProviderRuntimeOptions {
  paseoHome: string;
  logger: Logger;
  snapshotManager: Omit<ProviderSnapshotManagerOptions, "logger">;
}

export async function createAgentProviderRuntime(
  options: CreateAgentProviderRuntimeOptions,
): Promise<AgentProviderRuntime> {
  const snapshotManager = new ProviderSnapshotManager({
    ...options.snapshotManager,
    logger: options.logger.child({ module: "provider-snapshot-manager" }),
  });
  let shutdownPromise: Promise<void> | null = null;
  return {
    snapshotManager,
    setPaseoToolCatalogFactory: () => {},
    shutdown: () => {
      shutdownPromise ??= snapshotManager.shutdown();
      return shutdownPromise;
    },
  };
}
