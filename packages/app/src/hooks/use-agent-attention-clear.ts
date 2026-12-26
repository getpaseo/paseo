import { useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createAgentAttentionController } from "@/utils/agent-attention";
import { getIsAppActivelyVisible } from "@/utils/app-visibility";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import { isWeb } from "@/constants/platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";

type AttentionReason = "finished" | "error" | "permission" | null | undefined;

interface UseAgentAttentionClearParams {
  agentId: string | null | undefined;
  client: DaemonClient | null;
  isConnected: boolean;
  isAgentDataReady: boolean;
  requiresAttention: boolean;
  attentionReason: AttentionReason;
  isScreenFocused: boolean;
  workspaceKey: string | null;
  tabId: string;
  onError: (error: unknown) => void;
}

interface AgentAttentionClearController {
  clearOnInputFocus: () => void;
  clearOnPromptSend: () => void;
}

function readMatchingFocusRequest(workspaceKey: string | null, tabId: string): object | null {
  if (workspaceKey === null) return null;
  const request = useWorkspaceLayoutStore.getState().focusRequest;
  return request?.workspaceKey === workspaceKey && request.tabId === tabId ? request : null;
}

export function useAgentAttentionClear({
  agentId,
  client,
  isConnected,
  isAgentDataReady,
  requiresAttention,
  attentionReason,
  isScreenFocused,
  workspaceKey,
  tabId,
  onError,
}: UseAgentAttentionClearParams): AgentAttentionClearController {
  const [isAppVisible, setIsAppVisible] = useState<boolean>(() => getIsAppActivelyVisible());
  const clearAttention = useStableEvent(async (id: string) => {
    if (client) await client.clearAgentAttention(id);
  });
  const reportError = useStableEvent((error: unknown) => {
    // The timeline's reconnect status already explains a lost connection.
    if (isDaemonConnectionLostError(error)) return;
    onError(error);
  });
  const controller = useMemo(
    () =>
      createAgentAttentionController({
        clear: async () => {
          if (agentId) await clearAttention(agentId);
        },
        onError: reportError,
      }),
    [agentId, clearAttention, reportError],
  );
  const lastFocusRequestRef = useRef<object | null>(null);

  useEffect(() => {
    const updateVisibility = () => {
      setIsAppVisible(getIsAppActivelyVisible());
    };

    const appStateSubscription = AppState.addEventListener("change", updateVisibility);

    if (isWeb && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", updateVisibility);
      window.addEventListener("focus", updateVisibility);
      window.addEventListener("blur", updateVisibility);

      return () => {
        appStateSubscription.remove();
        document.removeEventListener("visibilitychange", updateVisibility);
        window.removeEventListener("focus", updateVisibility);
        window.removeEventListener("blur", updateVisibility);
      };
    }

    return () => {
      appStateSubscription.remove();
    };
  }, []);

  useEffect(() => {
    const matchingRequest = readMatchingFocusRequest(workspaceKey, tabId);
    lastFocusRequestRef.current = matchingRequest;
    controller.update({
      focused: isScreenFocused && isAppVisible,
      ready: Boolean(client && agentId && isConnected && isAgentDataReady),
      requiresAttention,
      attentionReason,
      focusRequest: matchingRequest,
    });
  }, [
    controller,
    client,
    agentId,
    isConnected,
    isAgentDataReady,
    isScreenFocused,
    isAppVisible,
    requiresAttention,
    attentionReason,
    workspaceKey,
    tabId,
  ]);

  // Listen for deliberate re-focuses of this tab without subscribing ChatAgentContent to
  // unrelated focusRequest transitions (which would otherwise re-render the outgoing chat during
  // workspace switches).
  useEffect(() => {
    if (workspaceKey === null) return undefined;
    return useWorkspaceLayoutStore.subscribe((state) => {
      const request = state.focusRequest;
      const matching =
        request?.workspaceKey === workspaceKey && request.tabId === tabId ? request : null;
      if (matching === null || matching === lastFocusRequestRef.current) return;
      lastFocusRequestRef.current = matching;
      controller.focus();
    });
  }, [controller, tabId, workspaceKey]);

  return {
    clearOnInputFocus: controller.focus,
    clearOnPromptSend: controller.focus,
  };
}
