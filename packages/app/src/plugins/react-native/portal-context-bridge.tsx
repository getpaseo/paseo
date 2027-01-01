import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { usePluginRuntimeContextBridge } from "@getpaseo/plugin/client/host";
import { useCallback, type ReactNode } from "react";
import { ToastApiProvider, useToast as useAppToast } from "@/contexts/toast-api-context";
import { usePluginInstallationServerIdBridge } from "../installation-provider";

export type PluginPortalContextBridge = (content: ReactNode) => ReactNode;

/**
 * Re-provides the shared plugin runtime contexts (`QueryClient`, toast API, installation server ID,
 * and SDK runtime bridge) across portal boundaries such as bottom sheets and modals.
 */
export function usePluginPortalContextBridge(): PluginPortalContextBridge {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const bridgePluginRuntime = usePluginRuntimeContextBridge();
  const bridgePluginServerId = usePluginInstallationServerIdBridge();

  return useCallback<PluginPortalContextBridge>(
    (content) => (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          {bridgePluginServerId(bridgePluginRuntime(content))}
        </ToastApiProvider>
      </QueryClientProvider>
    ),
    [bridgePluginRuntime, bridgePluginServerId, queryClient, toast],
  );
}
