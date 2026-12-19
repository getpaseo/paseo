import { useEffect, useLayoutEffect } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";

export function usePrepareAgentTimelines(
  { serverId }: WorkspaceRef,
  visibleAgentIds: readonly string[],
): void {
  useEffect(() => {
    for (const agentId of visibleAgentIds) {
      void getHostRuntimeStore()
        .prepareAgentTimeline(serverId, agentId)
        .catch(() => undefined);
    }
  }, [serverId, visibleAgentIds]);
}

/** Tells timeline sync which of this workspace's agents are on screen. */
export function usePublishVisibleAgentTimelines(
  { serverId, key }: WorkspaceRef,
  visibleAgentIds: readonly string[],
): void {
  const timelineSync = useSessionStore(
    (state) => state.sessions[serverId]?.viewedTimelineSync ?? null,
  );
  useLayoutEffect(() => {
    if (!timelineSync) {
      return;
    }
    timelineSync.replaceVisibleAgentIds(key, [...visibleAgentIds]);
  }, [key, timelineSync, visibleAgentIds]);
}

export function useReleaseVisibleAgentTimelines({ serverId, key }: WorkspaceRef): void {
  const timelineSync = useSessionStore(
    (state) => state.sessions[serverId]?.viewedTimelineSync ?? null,
  );
  useEffect(() => {
    if (!timelineSync) {
      return;
    }
    return () => timelineSync.replaceVisibleAgentIds(key, []);
  }, [key, timelineSync]);
}

/** The agent and terminal the user is looking at, published while the panes are on screen. */
export function usePublishFocusedPaneTarget(
  { serverId }: WorkspaceRef,
  input: { isPaneFocused: boolean; target: WorkspaceTabTarget | null },
): void {
  const { isPaneFocused, target } = input;
  const agentId = target?.kind === "agent" ? target.agentId : null;
  const terminalId = target?.kind === "terminal" ? target.terminalId : null;
  const setFocusedAgentId = useSessionStore((state) => state.setFocusedAgentId);
  const setFocusedTerminalId = useSessionStore((state) => state.setFocusedTerminalId);
  useEffect(() => {
    if (!isPaneFocused) {
      return;
    }
    setFocusedAgentId(serverId, agentId);
    setFocusedTerminalId(serverId, terminalId);
  }, [agentId, terminalId, isPaneFocused, serverId, setFocusedAgentId, setFocusedTerminalId]);
}

export function useClearFocusedPaneTargetOnBlur(
  { serverId }: WorkspaceRef,
  isFocused: boolean,
): void {
  const setFocusedAgentId = useSessionStore((state) => state.setFocusedAgentId);
  const setFocusedTerminalId = useSessionStore((state) => state.setFocusedTerminalId);
  useEffect(() => {
    if (!isFocused) {
      return;
    }
    return () => {
      setFocusedAgentId(serverId, null);
      setFocusedTerminalId(serverId, null);
    };
  }, [isFocused, serverId, setFocusedAgentId, setFocusedTerminalId]);
}
