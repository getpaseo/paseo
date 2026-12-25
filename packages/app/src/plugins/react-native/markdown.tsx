import type { MarkdownProps } from "@getpaseo/plugin/client/ui";
import { useEffect, type ReactNode } from "react";
import { useAssistantFileLinkEnvironment, type InlinePathTarget } from "@/assistant-file-links";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  useWorkspacePathOpener,
  WorkspaceLinkEnvironment,
} from "@/screens/workspace/markdown-links";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import {
  createWorkspaceFileTabTarget,
  type OpenFileDisposition,
  type WorkspaceFileLocation,
} from "@/workspace/file-open";
import { PluginCodeBlockFallbackSurface } from "../code-block-renderers";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginInstallationServerId } from "../installation-provider";
import { useLeavePluginOverlay } from "../overlay-leave";

export function Markdown({ children, workspace }: MarkdownProps) {
  const installationServerId = usePluginInstallationServerId();
  if (!children) return null;

  let content: ReactNode;
  if (workspace === undefined) {
    content = <HostMarkdown text={children} serverId={installationServerId} />;
  } else {
    const serverId = typeof workspace === "string" ? installationServerId : workspace.hostId;
    const workspaceId = typeof workspace === "string" ? workspace : workspace.id;
    content = (
      <NamedWorkspaceLinks serverId={serverId ?? ""} workspaceId={workspaceId}>
        <HostMarkdown text={children} serverId={serverId} />
      </NamedWorkspaceLinks>
    );
  }

  if (!installationServerId) return content;
  return (
    <PluginCodeBlockFallbackSurface serverId={installationServerId}>
      {content}
    </PluginCodeBlockFallbackSurface>
  );
}

/** Markdown whose files are on `serverId`. */
function HostMarkdown({ text, serverId }: { text: string; serverId: string | undefined }) {
  const runtimeClient = useHostRuntimeClient(serverId ?? "");
  if (!serverId) return <MarkdownRenderer text={text} />;
  const client = runtimeClient?.readFile ? runtimeClient : null;
  return <MarkdownRenderer text={text} serverId={serverId} client={client} />;
}

/**
 * Links of a workspace the plugin names, which need not be the one around it. Nothing resolves
 * against the surrounding workspace unless it is the named one, whose panes then open the links.
 */
function NamedWorkspaceLinks({
  serverId,
  workspaceId,
  children,
}: {
  serverId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const surrounding = useAssistantFileLinkEnvironment();
  const descriptor = useWorkspace(serverId, workspaceId);
  const id = descriptor?.id ?? workspaceId;
  const panes =
    surrounding.workspace?.serverId === serverId && surrounding.workspace.workspaceId === id
      ? surrounding
      : null;

  // Every way of going somewhere from here leaves the overlay the Markdown may be in first.
  const leaveOverlay = useLeavePluginOverlay();
  const showWorkspace = useStableEvent(() => {
    leaveOverlay();
    navigateToWorkspace({ serverId, workspaceId: id });
  });
  const openFile = useStableEvent((location: WorkspaceFileLocation) => {
    leaveOverlay();
    navigateToWorkspace({
      serverId,
      workspaceId: id,
      target: createWorkspaceFileTabTarget(location),
    });
  });
  const opener = useWorkspacePathOpener({
    serverId,
    workspaceId: id,
    openFile,
    beforeOpenDirectory: showWorkspace,
  });
  useEffect(() => () => opener.cancel(), [opener]);
  const openPath = useStableEvent((target: InlinePathTarget, disposition: OpenFileDisposition) => {
    if (!panes?.onOpenWorkspaceFile) {
      void opener.open(target, disposition);
      return;
    }
    leaveOverlay();
    panes.onOpenWorkspaceFile(target, disposition);
  });

  const { openBrowser } = usePluginHostNavigation(serverId);
  const openBrowserUrl = useStableEvent((url: string) => {
    leaveOverlay();
    if (panes) {
      panes.onOpenBrowserUrl?.(url);
    } else {
      openBrowser?.({ url, workspaceId: id });
    }
  });

  // A workspace the host does not have opens nothing.
  const isKnown = getWorkspaceDirectory(descriptor) !== null;
  const opensFiles = Boolean(panes?.onOpenWorkspaceFile) || isKnown;
  const opensUrls = panes ? Boolean(panes.onOpenBrowserUrl) : isKnown && Boolean(openBrowser);

  return (
    <WorkspaceLinkEnvironment
      serverId={serverId}
      workspaceId={id}
      paneWorkspace={panes?.workspace}
      onOpenWorkspaceFile={opensFiles ? openPath : undefined}
      onOpenBrowserUrl={opensUrls ? openBrowserUrl : undefined}
    >
      {children}
    </WorkspaceLinkEnvironment>
  );
}
