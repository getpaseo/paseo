import { useRetainedPanelActive } from "@/components/retained-panel";
import { useCallback, useLayoutEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import Terminal from "lucide-react-native/icons/terminal";
import { Text, View } from "react-native";
import invariant from "tiny-invariant";
import type { ListTerminalsResponse } from "@getpaseo/protocol/messages";
import { deriveTerminalActivityStatusBucket } from "@getpaseo/protocol/terminal-activity";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { usePaneContext, usePaneFocus, usePaneTarget } from "@/panels/pane-context";
import { createLazyPanel } from "@/panels/lazy-panel";
import { PanelLoading } from "@/panels/panel-loading";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { terminalTabLabel } from "@/panels/tab-labels";
import { queryClient } from "@/data/query-client";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { showExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceDirectory, useWorkspaceFields } from "@/stores/session-store-hooks";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import type { TerminalLocalFileLinkTarget } from "@/terminal/local-links/terminal-local-link-provider";
import type { OpenFileDisposition } from "@/workspace/file-open";
import { createInlinePathOpener } from "@/assistant-file-links";

// The pane pulls in xterm, so it loads the first time a terminal tab renders instead of
// shipping in the entry bundle.
const TerminalPane = createLazyPanel(
  async () => (await import("@/components/terminal-pane")).TerminalPane,
  <PanelLoading testID="terminal-panel-loading" />,
);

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
  const { workspace, commands } = usePaneContext();
  const { openFileInWorkspace } = commands;
  const target = usePaneTarget();
  const { serverId, workspaceId } = workspace;
  const { isWorkspaceFocused, isPaneFocused } = usePaneFocus();
  const active = useRetainedPanelActive() && isWorkspaceFocused;
  const workspaceFields = useWorkspaceFields(serverId, workspaceId, (w) => ({
    workspaceDirectory: w.workspaceDirectory,
  }));
  const workspaceDirectory = workspaceFields?.workspaceDirectory || null;
  const isCompact = useIsCompactFormFactor();
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openDirectory = useCallback(
    (directoryPath: string) =>
      openWorkspaceExplorerDirectory({
        workspace,
        workspaceRoot: workspaceDirectory,
        directoryPath,
        isCompact,
        onOutsideDirectory: openOutsideDirectory,
      }),
    [workspace, workspaceDirectory, isCompact, openOutsideDirectory],
  );
  const pathOpener = useMemo(
    () =>
      createInlinePathOpener({
        preserveResolvedFilePath: true,
        pendingOpens: "all",
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile: (location, disposition) => openFileInWorkspace({ location, disposition }),
        openDirectory,
        openOutsideDirectory,
      }),
    [client, openDirectory, openFileInWorkspace, openOutsideDirectory, workspaceDirectory],
  );
  useLayoutEffect(() => {
    return () => pathOpener.cancel();
  }, [pathOpener, active]);
  const handleOpenPath = useCallback(
    (linkTarget: TerminalLocalFileLinkTarget, disposition: OpenFileDisposition) => {
      if (active) void pathOpener.open(linkTarget, disposition);
    },
    [active, pathOpener],
  );
  const handleOpenFileExplorer = useCallback(() => {
    if (!workspaceDirectory) {
      return;
    }
    showExplorerSidebar({
      isCompact,
      workspaceKey: workspace.key,
    });
  }, [isCompact, workspace.key, workspaceDirectory]);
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
