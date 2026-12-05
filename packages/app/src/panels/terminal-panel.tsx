import { useCallback, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Terminal } from "lucide-react-native";
import { Text, View } from "react-native";
import invariant from "tiny-invariant";
import type { TerminalLocalFileLinkTarget } from "@/terminal/local-links/terminal-local-link-provider";
import type { OpenFileDisposition } from "@/workspace/file-open";
import type { ListTerminalsResponse } from "@getpaseo/protocol/messages";
import { deriveTerminalActivityStatusBucket } from "@getpaseo/protocol/terminal-activity";
import { createInlinePathOpener } from "@/assistant-file-links";
import { TerminalPane } from "@/components/terminal-pane";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { terminalTabLabel } from "@/panels/tab-labels";
import { queryClient } from "@/data/query-client";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { openExplorerSidebarView, showExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceDirectory, useWorkspaceFields } from "@/stores/session-store-hooks";

type ListTerminalsPayload = ListTerminalsResponse["payload"];

const CENTERED_PADDED_STYLE = {
  flex: 1,
  alignItems: "center",
  justifyContent: "center",
  padding: 16,
} as const;

function useTerminalPanelDescriptor(
  target: { kind: "terminal"; terminalId: string },
  context: { serverId: string; workspaceId: string },
): PanelDescriptor {
  const { t } = useTranslation();
  const client = useSessionStore((state) => state.sessions[context.serverId]?.client ?? null);
  const workspaceDirectory = useWorkspaceDirectory(context.serverId, context.workspaceId);
  const terminalsQuery = useQuery(
    {
      queryKey: buildTerminalsQueryKey(
        context.serverId,
        workspaceDirectory,
        context.workspaceId || null,
      ),
      enabled: Boolean(client && workspaceDirectory),
      queryFn: async (): Promise<ListTerminalsPayload> => {
        if (!client || !workspaceDirectory) {
          throw new Error("Workspace directory not found");
        }
        return client.listTerminals(workspaceDirectory, undefined, {
          workspaceId: context.workspaceId || undefined,
        });
      },
      staleTime: 5_000,
    },
    queryClient,
  );
  const terminal =
    terminalsQuery.data?.terminals.find((entry) => entry.id === target.terminalId) ?? null;
  const label = terminalTabLabel(terminal, t("workspace.tabs.fallback.terminal"));

  return {
    label,
    subtitle: t("workspace.tabs.fallback.terminal"),
    tooltip: label,
    titleState: terminalsQuery.isPending ? "loading" : "ready",
    icon: Terminal,
    statusBucket: deriveTerminalActivityStatusBucket(terminal?.activity),
  };
}

function TerminalPanel() {
  const { serverId, workspaceId, target, openFileInWorkspace } = usePaneContext();
  const { isWorkspaceFocused, isPaneFocused } = usePaneFocus();
  const workspaceFields = useWorkspaceFields(serverId, workspaceId, (w) => ({
    workspaceDirectory: w.workspaceDirectory,
  }));
  const workspaceDirectory = workspaceFields?.workspaceDirectory || null;
  const isCompact = useIsCompactFormFactor();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const { revealDirectory } = useFileExplorerActions({
    serverId,
    workspaceId,
    workspaceRoot: workspaceDirectory,
  });
  const openDirectory = useCallback(
    (path: string) => {
      void revealDirectory(path);
      openExplorerSidebarView({ isCompact, workspaceKey, view: "files" });
    },
    [isCompact, revealDirectory, workspaceKey],
  );
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const pathOpener = useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile: (location, disposition) => openFileInWorkspace({ location, disposition }),
        openDirectory,
        openOutsideDirectory,
      }),
    [client, openDirectory, openFileInWorkspace, openOutsideDirectory, workspaceDirectory],
  );
  useEffect(() => {
    return () => pathOpener.cancel();
  }, [pathOpener, isWorkspaceFocused]);
  const handleOpenPath = useCallback(
    (linkTarget: TerminalLocalFileLinkTarget, disposition: OpenFileDisposition) => {
      if (isWorkspaceFocused)
        void pathOpener.open({ ...linkTarget, raw: linkTarget.path }, disposition);
    },
    [isWorkspaceFocused, pathOpener],
  );
  const handleOpenFileExplorer = useCallback(() => {
    if (!workspaceDirectory) {
      return;
    }
    showExplorerSidebar({
      isCompact,
      workspaceKey,
    });
  }, [isCompact, workspaceKey, workspaceDirectory]);
  const handleOpenBrowserUrl = useCallback(
    (url: string) => openUrlInWorkspaceBrowser({ serverId, workspaceId, url }),
    [serverId, workspaceId],
  );
  invariant(target.kind === "terminal", "TerminalPanel requires terminal target");

  if (!workspaceDirectory) {
    return (
      <View style={CENTERED_PADDED_STYLE}>
        <Text>Workspace directory not found.</Text>
      </View>
    );
  }

  return (
    <TerminalPane
      serverId={serverId}
      cwd={workspaceDirectory}
      terminalId={target.terminalId}
      isWorkspaceFocused={isWorkspaceFocused}
      isPaneFocused={isPaneFocused}
      onOpenFileExplorer={handleOpenFileExplorer}
      onOpenPath={handleOpenPath}
      onOpenBrowserUrl={handleOpenBrowserUrl}
    />
  );
}

export const terminalPanelRegistration = definePanel("terminal", {
  component: TerminalPanel,
  useDescriptor: useTerminalPanelDescriptor,
});
