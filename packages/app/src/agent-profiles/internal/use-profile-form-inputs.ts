import { useEffect } from "react";
import { useHostQuery } from "@/data/host-query";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import type { AgentProfileFormModel, AgentProfileFormState } from "./profile-form-model";

/**
 * Agent profiles are host-wide, so the catalog is probed in the daemon's home
 * directory (`cwd: null` for the snapshot, `~` for the feature listing) rather
 * than in a workspace. A profile that resolved against one project's directory
 * would name models the next project cannot launch.
 */
const HOME_SCOPE_CWD = "~";

export function useAgentProfileFormCatalog(input: {
  serverId: string;
  model: AgentProfileFormModel;
}): void {
  const { entries } = useProvidersSnapshot(input.serverId, { cwd: null });

  useEffect(() => {
    if (!entries) {
      return;
    }
    input.model.applyProviderCatalog(entries);
  }, [entries, input.model]);
}

export function useAgentProfileFormControls(input: {
  serverId: string;
  model: AgentProfileFormModel;
  state: AgentProfileFormState;
}): void {
  const request = input.state.controlsRequest;
  const requestKey = input.state.controlsRequestKey;

  // `dataShape: "value"` and not `"list"`: a list shape keeps the previous
  // page's data while the next request is in flight, which would hand the
  // features of one provider/model combination to the key of another.
  const controlsQuery = useHostQuery({
    serverId: input.serverId,
    queryKey: ["agentProfileControls", input.serverId, requestKey],
    dataShape: "value",
    staleTimeMs: 5 * 60 * 1000,
    enabled: Boolean(request),
    retry: false,
    read: async (client) => {
      if (!request) {
        throw new Error("Missing provider controls request");
      }
      const payload = await client.listProviderControls({ ...request, cwd: HOME_SCOPE_CWD });
      if (payload.error) {
        throw new Error(payload.error);
      }
      return { controls: payload.controls ?? [], options: payload.options ?? {} };
    },
  });

  const { data, isError } = controlsQuery;
  const { model } = input;

  useEffect(() => {
    if (!requestKey || !data) {
      return;
    }
    model.applyControls(requestKey, data);
  }, [data, model, requestKey]);

  useEffect(() => {
    if (!requestKey || !isError) {
      return;
    }
    model.applyControlsUnavailable(requestKey);
  }, [isError, model, requestKey]);
}
