import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  createDesiredStateReconciler,
  type DesiredStateReconciler,
} from "@/sync/desired-state-reconciler";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { isSameWorkspaceSubagent, selectOpenTabAgents } from "./open-tab-labels";

export type OpenAgentTabLabelState = "open" | "closed";

export interface OpenAgentTabLabelReconcilerPorts {
  label: string;
  getAgent: (agentId: string) => Agent | null | undefined;
  getClient: () => Pick<DaemonClient, "updateAgent"> | null;
  isConnected: () => boolean;
  onError?: (agentId: string, desired: OpenAgentTabLabelState, error: unknown) => void;
}

export function createOpenAgentTabLabelReconciler(
  ports: OpenAgentTabLabelReconcilerPorts,
): DesiredStateReconciler<OpenAgentTabLabelState> {
  return createDesiredStateReconciler<OpenAgentTabLabelState>({
    getObserved: (agentId) => {
      const agent = ports.getAgent(agentId);
      if (!isSameWorkspaceSubagent(agent, ports.getAgent)) {
        return "closed";
      }
      return agent.labels[ports.label] === "true" ? "open" : "closed";
    },
    shouldHoldOnError: (error) =>
      error instanceof DaemonConnectionError ||
      (error instanceof Error && error.name === "DaemonConnectionError"),
    apply: async (agentId, target) => {
      const client = ports.getClient();
      if (!client || !ports.isConnected()) {
        throw new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
      }
      await client.updateAgent(agentId, {
        labels: { [ports.label]: target === "open" ? "true" : "false" },
      });
    },
    onError: (agentId, desired, error) => {
      ports.onError?.(agentId, desired, error);
    },
  });
}

export function useOpenAgentTabLabels(input: {
  client: Pick<DaemonClient, "updateAgent"> | null;
  serverId: string;
  workspaceId?: string | null;
  tabs: WorkspaceTab[];
  closingTabIds: ReadonlySet<string>;
  enabled: boolean;
  getClientId: () => Promise<string>;
}): void {
  const isConnected = useHostRuntimeIsConnected(input.serverId);
  const [label, setLabel] = useState<string | null>(null);
  // The close command clears the label before it removes the tab from the layout.
  const tabs = useMemo(
    () => input.tabs.filter((tab) => !input.closingTabIds.has(tab.tabId)),
    [input.tabs, input.closingTabIds],
  );
  const openAgentIds = useMemo(
    () => tabs.flatMap((tab) => (tab.target.kind === "agent" ? [tab.target.agentId] : [])),
    [tabs],
  );
  // Only the agents with open tabs can need a label. Subscribing to the whole agent map would
  // re-render the workspace screen on every update to any agent on the host.
  const openAgents = useSessionStore(
    useShallow((state) =>
      selectOpenTabAgents(state, { serverId: input.serverId, agentIds: openAgentIds }),
    ),
  );

  const clientRef = useRef(input.client);
  clientRef.current = input.client;
  const isConnectedRef = useRef(isConnected);
  isConnectedRef.current = isConnected;
  const serverIdRef = useRef(input.serverId);
  serverIdRef.current = input.serverId;
  const trackedSubagentIdsRef = useRef(new Set<string>());
  const reconcilerRef = useRef<{
    label: string;
    reconciler: DesiredStateReconciler<OpenAgentTabLabelState>;
  } | null>(null);

  useEffect(() => {
    const getClientId = input.getClientId;
    let cancelled = false;
    void (async () => {
      try {
        const clientId = await getClientId();
        if (!cancelled) {
          setLabel(getOpenAgentTabLabel(clientId));
        }
      } catch (error) {
        console.warn("[OpenAgentTabLabels] Failed to resolve client ID", { error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [input.getClientId]);

  useEffect(() => {
    if (!label) {
      reconcilerRef.current = null;
      trackedSubagentIdsRef.current.clear();
      return;
    }

    const reconciler = createOpenAgentTabLabelReconciler({
      label,
      getAgent: (agentId) => {
        const session = useSessionStore.getState().sessions[serverIdRef.current];
        return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      },
      getClient: () => clientRef.current,
      isConnected: () => isConnectedRef.current,
      onError: (agentId, desired, error) => {
        console.warn("[OpenAgentTabLabels] Failed to sync open subagent tab", {
          error,
          agentId,
          desired,
        });
      },
    });
    const trackedSubagentIds = trackedSubagentIdsRef.current;
    reconcilerRef.current = { label, reconciler };

    return () => {
      reconciler.flush();
      reconciler.dispose();
      if (reconcilerRef.current?.reconciler === reconciler) {
        reconcilerRef.current = null;
      }
      trackedSubagentIds.clear();
    };
  }, [input.serverId, label]);

  useEffect(() => {
    const active = reconcilerRef.current;
    if (!active || !input.enabled || !label) {
      return;
    }
    const { reconciler } = active;
    const session = useSessionStore.getState().sessions[input.serverId];
    const openById = new Map(openAgentIds.map((agentId, index) => [agentId, openAgents[index]]));
    const lookupAgent = (agentId: string): Agent | null | undefined =>
      openById.get(agentId) ?? session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);

    const openSameWorkspaceSubagents = new Set<string>();
    for (const agentId of openAgentIds) {
      reconciler.onObservedChange(agentId);
      const agent = lookupAgent(agentId);
      if (isSameWorkspaceSubagent(agent, lookupAgent)) {
        openSameWorkspaceSubagents.add(agentId);
        trackedSubagentIdsRef.current.add(agentId);
        reconciler.setDesired(agentId, "open");
      } else if (trackedSubagentIdsRef.current.has(agentId)) {
        reconciler.setDesired(agentId, "closed");
        trackedSubagentIdsRef.current.delete(agentId);
      }
    }

    for (const trackedId of Array.from(trackedSubagentIdsRef.current)) {
      if (openSameWorkspaceSubagents.has(trackedId)) continue;
      reconciler.onObservedChange(trackedId);
      reconciler.setDesired(trackedId, "closed");
      if (!reconciler.getEntry(trackedId)) {
        trackedSubagentIdsRef.current.delete(trackedId);
      }
    }

    const normalizedWorkspaceId = normalizeWorkspaceOpaqueId(input.workspaceId);
    if (normalizedWorkspaceId && session) {
      for (const agent of session.agents.values()) {
        if (
          agent.labels[label] === "true" &&
          !openSameWorkspaceSubagents.has(agent.id) &&
          normalizeWorkspaceOpaqueId(agent.workspaceId) === normalizedWorkspaceId &&
          isSameWorkspaceSubagent(agent, lookupAgent)
        ) {
          reconciler.setDesired(agent.id, "closed");
        }
      }
    }

    if (input.client && isConnected) {
      reconciler.flush();
    }
  }, [
    input.client,
    input.enabled,
    input.serverId,
    input.workspaceId,
    isConnected,
    label,
    openAgentIds,
    openAgents,
  ]);
}
