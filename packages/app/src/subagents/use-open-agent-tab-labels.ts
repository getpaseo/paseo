import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getOpenAgentTabLabel } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/shallow";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { getAgentTabsNeedingOpenLabel, selectOpenTabAgents } from "./open-tab-labels";

function increment(value: number): number {
  return value + 1;
}

export function useOpenAgentTabLabels(input: {
  client: Pick<DaemonClient, "updateAgent"> | null;
  serverId: string;
  tabs: WorkspaceTab[];
  closingTabIds: ReadonlySet<string>;
  enabled: boolean;
  getClientId: () => Promise<string>;
}): void {
  // The close command clears the label before it removes the tab from the layout.
  const tabs = useMemo(
    () => input.tabs.filter((tab) => !input.closingTabIds.has(tab.tabId)),
    [input.tabs, input.closingTabIds],
  );
  const openAgentIds = useMemo(
    () => tabs.flatMap((tab) => (tab.target.kind === "agent" ? [tab.target.agentId] : [])),
    [tabs],
  );
  const openAgentIdSet = useMemo(() => new Set(openAgentIds), [openAgentIds]);
  // Only the agents with open tabs can need a label. Subscribing to the whole agent map would
  // re-render the workspace screen on every update to any agent on the host.
  const openAgents = useSessionStore(
    useShallow((state) =>
      selectOpenTabAgents(state, { serverId: input.serverId, agentIds: openAgentIds }),
    ),
  );
  const pendingAgentIdsRef = useRef(new Set<string>());
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Updated by an effect so the catch of a canceled run still sees the current open tabs and
  // decides whether to schedule a retry.
  const openAgentIdSetRef = useRef<ReadonlySet<string>>(openAgentIdSet);
  const [retryVersion, setRetryVersion] = useState(0);

  useEffect(
    () => () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    openAgentIdSetRef.current = openAgentIdSet;
  }, [openAgentIdSet]);

  useEffect(() => {
    const client = input.client;
    if (!client || !input.enabled) {
      return;
    }
    const getClientId = input.getClientId;
    let cancelled = false;

    const agentsById = new Map(openAgentIds.map((agentId, index) => [agentId, openAgents[index]]));
    for (const agentId of pendingAgentIdsRef.current) {
      if (!agentsById.has(agentId)) {
        pendingAgentIdsRef.current.delete(agentId);
      }
    }
    if (agentsById.size === 0) {
      return;
    }

    void (async () => {
      try {
        const clientId = await getClientId();
        if (cancelled) return;
        const label = getOpenAgentTabLabel(clientId);
        const agentIds = getAgentTabsNeedingOpenLabel({
          tabs,
          getAgent: (agentId) => agentsById.get(agentId),
          label,
          pendingAgentIds: pendingAgentIdsRef.current,
        });
        for (const agentId of agentIds) {
          if (cancelled) continue;
          pendingAgentIdsRef.current.add(agentId);
          try {
            await client.updateAgent(agentId, { labels: { [label]: "true" } });
          } catch (error) {
            console.warn("[OpenAgentTabLabels] Failed to mark open subagent tab", {
              error,
              agentId,
            });
            if (openAgentIdSetRef.current.has(agentId)) {
              retryTimerRef.current ??= setTimeout(() => {
                retryTimerRef.current = null;
                setRetryVersion(increment);
              }, 2_000);
            }
          } finally {
            pendingAgentIdsRef.current.delete(agentId);
          }
        }
      } catch (error) {
        if (!cancelled) {
          console.warn("[OpenAgentTabLabels] Failed to resolve client ID", { error });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    input.client,
    input.enabled,
    input.getClientId,
    tabs,
    openAgentIds,
    openAgents,
    retryVersion,
  ]);
}
