import { useCallback } from "react";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { archiveProviderSubagentsOptimistic } from "./provider-store";

export function useArchiveProviderSubagent(
  serverId: string,
): (parentAgentId: string, subagentId: string) => void {
  const toast = useToast();
  const runtime = useHostRuntimeStore();

  return useCallback(
    (parentAgentId: string, subagentId: string) => {
      const session = useSessionStore.getState().sessions[serverId];
      void (async () => {
        const result = await archiveProviderSubagentsOptimistic({
          client: runtime.getClient(serverId) ?? session?.client ?? null,
          supportsProviderSubagentArchive:
            session?.serverInfo?.features?.providerSubagentArchive === true,
          serverId,
          parentAgentId,
          subagentIds: [subagentId],
        });
        if (result.failures.length > 0) {
          toast.error(toErrorMessage(result.failures[0].error));
        }
      })();
    },
    [runtime, serverId, toast],
  );
}
