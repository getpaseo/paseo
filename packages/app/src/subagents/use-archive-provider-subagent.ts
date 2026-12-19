import { useCallback } from "react";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";

export function useArchiveProviderSubagent(
  serverId: string,
): (parentAgentId: string, subagentId: string) => void {
  const toast = useToast();
  const runtime = useHostRuntimeStore();

  return useCallback(
    (parentAgentId: string, subagentId: string) => {
      void (async () => {
        const result = await runtime.archiveProviderSubagents(serverId, parentAgentId, [
          subagentId,
        ]);
        if (result.failures.length > 0) {
          toast.error(toErrorMessage(result.failures[0].error));
        }
      })();
    },
    [runtime, serverId, toast],
  );
}
