import type { TerminalProfile } from "@getpaseo/protocol/messages";
import type { OpenInSidePanePreferences } from "@/hooks/use-settings";
import type { WorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { BulkCloseScope } from "@/workspace-tabs/close";
import type {
  ExplorerSidebarCommand,
  ExplorerSidebarQuery,
} from "@/workspace-tabs/explorer-sidebar";
import type {
  OpenPreferredWorkspaceTargetInput,
  OpenWorkspaceTargetInput,
} from "@/workspace-tabs/open-beside";
import type { ProviderCommandProviders } from "@/utils/provider-command-templates";
import type { WorkspaceCommands } from "./commands";

/** Layout store slice consumed by workspace commands. */
export type WorkspaceLayoutStoreSnapshot = Pick<
  WorkspaceLayoutStore,
  | "layoutByWorkspace"
  | "focusRestorationByWorkspace"
  | "openTab"
  | "replaceTab"
  | "setTabState"
  | "selectTabInPane"
  | "focusPane"
  | "splitPane"
  | "splitPaneEmpty"
  | "moveTabToPane"
  | "resizeSplit"
  | "reorderTabsInPane"
>;

export interface WorkspaceLayoutStoreApi {
  getState(): WorkspaceLayoutStoreSnapshot;
}

/** Tab and pane close/reopen capability supplied by the host environment. */
export interface WorkspaceTabCloseHost {
  closeTab(workspaceKey: string, tabId: string): Promise<boolean>;
  closeTabs(
    workspaceKey: string,
    tabIds: readonly string[],
    scope: BulkCloseScope,
  ): Promise<boolean>;
  closePane(workspaceKey: string, paneId: string): Promise<boolean>;
  reopenClosedTab(workspaceKey: string): Promise<boolean> | boolean;
}

/** Where a newly created tab lands: beside the existing tabs of a pane, or in place of a tab. */
export type WorkspaceTabDestination =
  | { kind: "open"; paneId?: string }
  | { kind: "replace"; tabId: string };

/** Copy-flow messages the model shows through `WorkspaceHostPort.translate`. */
export type WorkspaceMessageKey =
  | "workspace.tabs.toasts.copyFailed"
  | "workspace.tabs.toasts.agentIdCopiedLabel"
  | "workspace.tabs.toasts.terminalIdCopiedLabel"
  | "workspace.tabs.toasts.resumeIdUnavailable"
  | "workspace.tabs.toasts.resumeCommandUnavailable"
  | "workspace.tabs.toasts.resumeCommandCopiedLabel"
  | "workspace.header.toasts.workspacePathUnavailable"
  | "workspace.header.toasts.workspacePathCopiedLabel"
  | "workspace.header.toasts.branchNameUnavailable"
  | "workspace.header.toasts.branchNameCopiedLabel";

/** External capabilities required by a `WorkspaceScreenModel`. */
export interface WorkspaceHostPort {
  /** Layout store. Production passes `useWorkspaceLayoutStore`; tests pass `createWorkspaceLayoutStore(...)`. */
  layout: WorkspaceLayoutStoreApi;
  /** Reveals a tab in the workspace and synchronizes compact overlays when applicable. */
  revealTab(workspaceKey: string, tabId: string): string | null;
  /** Guarded tab/pane close and reopen operations. */
  tabs: WorkspaceTabCloseHost;
  /** Called on user-initiated commands to relinquish an in-flight workspace switch cover. */
  onUserAction(): void;
  /** Schedules a callback on the next animation frame and returns a cancellation function. */
  scheduleNextFrame(callback: () => void): () => void;
  /** Toasts for command outcomes. */
  notify: { copied(label: string): void; error(message: string): void };
  translate(key: WorkspaceMessageKey): string;
  clipboard: { copy(text: string): Promise<void> };
  /** The provider session an agent can be resumed from, or null when it has none. */
  agents: { resumeSource(agentId: string): { provider: string; sessionId: string } | null };
  browsers: {
    /** Browser tabs exist only where the host embeds a browser. */
    isSupported(): boolean;
    /** Creates a browser and returns its id. A `sourceBrowserId` inherits that browser's profile. */
    create(input?: { url?: string; sourceBrowserId?: string }): string;
  };
  /** Explorer sidebar visibility and navigation. */
  explorer: {
    toggle(input: ExplorerSidebarCommand): void;
    openView(input: ExplorerSidebarQuery & { view: "files" | "changes" }): void;
  };
  /** Opens a target in the main area or beside it, according to the user's preference. */
  openTarget: {
    preferred(input: OpenPreferredWorkspaceTargetInput): string | null;
    beside(input: OpenWorkspaceTargetInput): string | null;
  };
}

/**
 * Facts and capabilities owned by hooks of the mounted workspace screen. The screen binds them
 * with `WorkspaceScreenModel.bindScreen`, and commands read them when they run, never earlier.
 * Phase 3 moves terminal creation into the model and deletes `createTerminal` from here.
 */
export interface WorkspaceScreenLive {
  directory: string | null;
  branchName: string | null;
  providers: ProviderCommandProviders;
  openInSidePane: OpenInSidePanePreferences;
  createTerminal(input: { profile?: TerminalProfile; destination: WorkspaceTabDestination }): void;
}

/** What a command group needs from the model that builds it. */
export interface WorkspaceCommandContext {
  workspaceKey: string;
  host: WorkspaceHostPort;
  commands: Pick<WorkspaceCommands, "tabs" | "panes">;
  live(): WorkspaceScreenLive | null;
}
