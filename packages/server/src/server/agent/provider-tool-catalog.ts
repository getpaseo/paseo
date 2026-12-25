import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

import type { AgentProviderRuntime } from "./provider-runtime.js";
import type { PaseoToolHostDependencies } from "./tools/paseo-tools.js";
import type { PaseoToolCatalog, PaseoToolRuntimeContext } from "./tools/types.js";

export interface AgentProviderToolCatalogWiring {
  createHostDependencies(context: PaseoToolRuntimeContext): PaseoToolHostDependencies;
  createManifest(dependencies: PaseoToolHostDependencies): Pick<PaseoToolCatalog, "tools">;
  getPaseoToolPolicy(callerAgentId: string): ProviderPaseoToolsPolicy | undefined;
}

export function createAgentProviderToolCatalogFactory(
  wiring: AgentProviderToolCatalogWiring,
): (callerAgentId?: string) => Pick<PaseoToolCatalog, "tools"> {
  return (callerAgentId?: string) =>
    wiring.createManifest(
      wiring.createHostDependencies(
        callerAgentId
          ? {
              callerAgentId,
              paseoToolPolicy: wiring.getPaseoToolPolicy(callerAgentId),
            }
          : {},
      ),
    );
}

export function setAgentProviderToolCatalogFactory(options: {
  agentProviderRuntime: Pick<AgentProviderRuntime, "setPaseoToolCatalogFactory">;
  enabled: boolean;
  wiring: AgentProviderToolCatalogWiring;
}): void {
  options.agentProviderRuntime.setPaseoToolCatalogFactory(
    options.enabled ? createAgentProviderToolCatalogFactory(options.wiring) : null,
  );
}
