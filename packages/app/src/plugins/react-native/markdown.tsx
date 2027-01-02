import { MermaidColorsContext } from "@/components/markdown/fence/mermaid/colors-context";
import { mergeMermaidOptions } from "@/components/markdown/fence/mermaid/options";
import type { MarkdownProps } from "@getpaseo/plugin/client/ui";
import { useMemo, useEffect, type ReactNode } from "react";
import { useAssistantFileLinkEnvironment, type InlinePathTarget } from "@/assistant-file-links";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { useAppSettings, type OpenInSidePanePreferences } from "@/hooks/use-settings";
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
import { workspaceRef } from "@/workspace/ref";
import {
  openPreferredWorkspaceTarget,
  openWorkspaceTargetAtLocation,
  openWorkspaceTargetBeside,
  type OpenWorkspaceTargetInput,
} from "@/workspace-tabs/open-beside";
import { usePluginHostNavigation } from "../host-navigation";
import { usePluginInstallationServerId } from "../installation-provider";
import {
  PluginMarkdownFallbackSurface,
  PluginMarkdownWorkspaceMatchers,
} from "../markdown-surface";
import { useLeavePluginOverlay } from "../overlay-leave";

export function Markdown({ children, workspace, mermaid, mermaidColors }: MarkdownProps) {
  const options = useMemo(
    () => mergeMermaidOptions(mermaidColors, mermaid),
    [mermaidColors, mermaid],
  );
  const installationServerId = usePluginInstallationServerId();
  if (!children) return null;

  let content: ReactNode;
  if (workspace === undefined) {
    content = <HostMarkdown text={children} serverId={installationServerId} />;
  } else {
    content = (
      <NamedWorkspaceMarkdown
        text={children}
        serverId={(typeof workspace === "string" ? installationServerId : workspace.hostId) ?? ""}
        workspaceId={typeof workspace === "string" ? workspace : workspace.id}
      />
    );
  }

  content = (
    <MermaidColorsContext.Provider value={options}>{content}</MermaidColorsContext.Provider>
  );
  if (!installationServerId) return content;
  return (
    <PluginMarkdownFallbackSurface serverId={installationServerId}>
      {content}
    </PluginMarkdownFallbackSurface>
  );
}

/** Markdown whose files are on `serverId`. */
function HostMarkdown({
  text,
  serverId,
  workspaceRoot,
}: {
  text: string;
  serverId: string | undefined;
  /** Omit to resolve against the surrounding workspace. */
  workspaceRoot?: string;
}) {
  const runtimeClient = useHostRuntimeClient(serverId ?? "");
  // The renderer is memoized: only a prop tells it that relative images now mean other files.
  // An `undefined` prop would still override the surrounding root, so it is left out.
  const root = workspaceRoot === undefined ? {} : { workspaceRoot };
  if (!serverId) return <MarkdownRenderer text={text} {...root} />;
  const client = runtimeClient?.readFile ? runtimeClient : null;
  return <MarkdownRenderer text={text} serverId={serverId} client={client} {...root} />;
}

/** Opens a file in a workspace that is not around the link, the way the link asked. */
function openFileTab(
  input: OpenWorkspaceTargetInput,
  disposition: OpenFileDisposition,
  preferences: OpenInSidePanePreferences,
) {
  if (disposition === "side") {
    openWorkspaceTargetBeside(input);
  } else if (disposition === "preferred") {
    openPreferredWorkspaceTarget({ ...input, source: "chatFiles", preferences });
  } else {
    openWorkspaceTargetAtLocation({ ...input, location: "main" });
  }
}

/**
 * Markdown of a workspace the plugin names, which need not be the one around it. Nothing resolves
 * against the surrounding workspace unless it is the named one, whose panes then open the links.
 */
function NamedWorkspaceMarkdown({
  text,
  serverId,
  workspaceId,
}: {
  text: string;
  serverId: string;
  workspaceId: string;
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
  const { openInSidePane } = useAppSettings().settings;
  const openFile = useStableEvent(
    (location: WorkspaceFileLocation, disposition: OpenFileDisposition) => {
      // The workspace goes on screen first, so a first visit's own tabs stay behind the file.
      showWorkspace();
      openFileTab(
        {
          workspaceKey: workspaceRef(serverId, id).key,
          target: createWorkspaceFileTabTarget(location),
        },
        disposition,
        openInSidePane,
      );
    },
  );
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
  const directory = getWorkspaceDirectory(descriptor);
  const isKnown = directory !== null;
  const opensFiles = Boolean(panes?.onOpenWorkspaceFile) || isKnown;
  const opensUrls = panes ? Boolean(panes.onOpenBrowserUrl) : isKnown && Boolean(openBrowser);

  return (
    <PluginMarkdownWorkspaceMatchers serverId={serverId} workspaceId={id}>
      <WorkspaceLinkEnvironment
        serverId={serverId}
        workspaceId={id}
        paneWorkspace={panes?.workspace}
        onOpenWorkspaceFile={opensFiles ? openPath : undefined}
        onOpenBrowserUrl={opensUrls ? openBrowserUrl : undefined}
      >
        <HostMarkdown text={text} serverId={serverId} workspaceRoot={directory ?? undefined} />
      </WorkspaceLinkEnvironment>
    </PluginMarkdownWorkspaceMatchers>
  );
}
