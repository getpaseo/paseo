import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "../../messages.js";
import { AgentProjector } from "../agent-projections.js";
import type { AgentCapabilityFlags, AgentMode, AgentProvider } from "../agent-sdk-types.js";
import type { StoredAgentRecord } from "../agent-storage.js";

export interface ProjectTestStoredAgentOptions {
  validProviders?: Iterable<AgentProvider>;
  effectiveOptionsFor?: (
    provider: AgentProvider,
    own: ProviderOptions | undefined,
  ) => ProviderOptions;
  capabilities?: AgentCapabilityFlags | null;
  availableModes?: AgentMode[];
  backgroundWork?: AgentSnapshotPayload["backgroundWork"];
  waitingOn?: number;
  localWaitingOn?: number;
}

/** Projects a stored agent record through `AgentProjector` with configurable test provider state. */
export function projectTestStoredAgent(
  record: StoredAgentRecord,
  options: ProjectTestStoredAgentOptions = {},
): AgentSnapshotPayload {
  const projector = new AgentProjector({
    agentManager: {
      effectiveOptionsFor: options.effectiveOptionsFor ?? ((_provider, own) => own ?? {}),
      resolveCapabilitiesFor: () => options.capabilities ?? null,
      getAgentBackgroundWorkSummary: () => options.backgroundWork,
      getAgentWaitingOn: () => options.waitingOn ?? 0,
      getAgentLocalWaitingOn: () => options.localWaitingOn ?? options.waitingOn ?? 0,
    },
    providerSnapshotManager: {
      listRegisteredProviderIds: () =>
        options.validProviders ? Array.from(options.validProviders) : [record.provider],
      peek: () => ({ modes: options.availableModes ?? [] }),
    },
  });
  return projector.projectStored(record);
}
