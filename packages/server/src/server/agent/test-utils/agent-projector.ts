import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "../../messages.js";
import { AgentProjector } from "../agent-projections.js";
import type { AgentProvider } from "../agent-sdk-types.js";
import type { StoredAgentRecord } from "../agent-storage.js";

export interface ProjectTestStoredAgentOptions {
  validProviders?: Iterable<AgentProvider>;
  effectiveOptionsFor?: (
    provider: AgentProvider,
    own: ProviderOptions | undefined,
  ) => ProviderOptions;
  backgroundWork?: AgentSnapshotPayload["backgroundWork"];
  waitingOn?: number;
}

/** Projects a stored agent record through `AgentProjector` with configurable test provider state. */
export function projectTestStoredAgent(
  record: StoredAgentRecord,
  options: ProjectTestStoredAgentOptions = {},
): AgentSnapshotPayload {
  const projector = new AgentProjector({
    agentManager: {
      effectiveOptionsFor: options.effectiveOptionsFor ?? ((_provider, own) => own ?? {}),
      resolveCapabilitiesFor: () => null,
      getAgentBackgroundWorkSummary: () => options.backgroundWork,
      getAgentWaitingOn: () => options.waitingOn ?? 0,
      getAgentLocalWaitingOn: () => 0,
    },
    providerSnapshotManager: {
      listRegisteredProviderIds: () =>
        options.validProviders ? Array.from(options.validProviders) : [record.provider],
      peek: () => ({ modes: [] }),
    },
  });
  return projector.projectStored(record);
}
