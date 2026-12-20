// File links, path opening and forge references for every Markdown surface in one workspace.
import { useMemo, type ReactNode } from "react";
import {
  AssistantFileLinkResolverProvider,
  createInlinePathOpener,
  type InlinePathTarget,
} from "@/assistant-file-links";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { OpenFileDisposition, WorkspaceFileLocation } from "@/workspace/file-open";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { getWorkspaceDirectory } from "./workspace-selectors";

/**
 * Opens a path written in Markdown, while the screen is focused. The screen owns the opener so it
 * can cancel a pending lookup when the user moves on.
 */
export function useWorkspaceMarkdownPathOpener({
  isFocused,
  activeTabId,
}: {
  isFocused: boolean;
  /** A file opened from Markdown is a child of this tab. */
  activeTabId: string | null;
}) {
  const workspace = useWorkspaceRef();
  const { serverId, workspaceId } = workspace;
  const { commands } = useWorkspaceScreenModel();
  const isCompact = useIsCompactFormFactor();
  const client = useHostRuntimeClient(serverId);
  const workspaceDirectory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  const openFile = useStableEvent((location: WorkspaceFileLocation) => {
    commands.files.openPreferred({ location, parentTabId: activeTabId });
  });
  const openOutsideDirectory = useOpenOutsideWorkspaceFolder(serverId);
  const openDirectory = useStableEvent((directoryPath: string) => {
    openWorkspaceExplorerDirectory({
      workspace,
      workspaceRoot: workspaceDirectory,
      directoryPath,
      isCompact,
      onOutsideDirectory: openOutsideDirectory,
    });
  });
  const opener = useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile,
        openDirectory,
        openOutsideDirectory,
      }),
    [workspaceDirectory, client, openFile, openDirectory, openOutsideDirectory],
  );
  const openPath = useStableEvent((target: InlinePathTarget, disposition: OpenFileDisposition) => {
    if (isFocused) void opener.open(target, disposition);
  });
  return { opener, openPath };
}

export function WorkspaceMarkdownLinks({
  onOpenWorkspaceFile,
  children,
}: {
  onOpenWorkspaceFile: (target: InlinePathTarget, disposition: OpenFileDisposition) => void;
  children: ReactNode;
}) {
  const workspace = useWorkspaceRef();
  const { serverId, workspaceId } = workspace;
  const { commands } = useWorkspaceScreenModel();
  const client = useHostRuntimeClient(serverId);
  const descriptor = useWorkspace(serverId, workspaceId);
  const toast = useToast();
  return (
    <AssistantFileLinkResolverProvider
      client={client}
      serverId={serverId}
      workspace={workspace}
      workspaceRoot={getWorkspaceDirectory(descriptor) ?? undefined}
      projectKind={descriptor?.projectKind ?? null}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      onOpenBrowserUrl={commands.create.browserUrl}
      toast={toast}
    >
      <ForgeShorthandProvider
        forge={descriptor?.forge}
        remoteUrl={descriptor?.gitRuntime?.remoteUrl}
        forgeWeb={descriptor?.forgeWeb}
      >
        {children}
      </ForgeShorthandProvider>
    </AssistantFileLinkResolverProvider>
  );
}
