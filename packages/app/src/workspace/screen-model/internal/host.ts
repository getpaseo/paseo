import type { CreateTerminalResponse, TerminalProfile } from "@getpaseo/protocol/messages";
import type { OpenInSidePanePreferences } from "@/hooks/use-settings";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { BulkCloseScope } from "@/workspace-tabs/close";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type {
  ExplorerSidebarCommand,
  ExplorerSidebarQuery,
} from "@/workspace-tabs/explorer-sidebar";
import type {
  OpenPreferredWorkspacePreviewInput,
  OpenPreferredWorkspaceTargetInput,
  OpenWorkspaceTargetInput,
} from "@/workspace-tabs/open-beside";
import type { ProviderCommandProviders } from "@/utils/provider-command-templates";
import type { WorkspaceCommands } from "./commands";
import type { PendingCreations } from "./pending-creations";

/** Layout store slice consumed by workspace commands. */
export type WorkspaceLayoutStoreSnapshot = Pick<
  WorkspaceLayoutStore,
  | "layoutByWorkspace"
  | "explorerSidebarPaneIdByWorkspace"
  | "focusRestorationByWorkspace"
  | "openTab"
  | "replaceTab"
  | "closeTab"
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
  subscribe(listener: () => void): () => void;
}

/** Pending terminal creations owned by the workspace, so close can cancel them silently. */
export interface PendingTerminalCloseHandler {
  has(terminalId: string): boolean;
  cancel(terminalId: string): void;
}

/** Tab and pane close/reopen capability supplied by the host environment. */
export interface WorkspaceTabCloseHost {
  closeTab(
    workspaceKey: string,
    tabId: string,
    options?: { pendingTerminals?: PendingTerminalCloseHandler },
  ): Promise<boolean>;
  closeTabs(
    workspaceKey: string,
    tabIds: readonly string[],
    scope: BulkCloseScope,
    options?: { pendingTerminals?: PendingTerminalCloseHandler },
  ): Promise<boolean>;
  closePane(
    workspaceKey: string,
    paneId: string,
    options?: { pendingTerminals?: PendingTerminalCloseHandler },
  ): Promise<boolean>;
  reopenClosedTab(workspaceKey: string): Promise<boolean> | boolean;
}

/** Where a newly created tab lands: beside the existing tabs of a pane, or in place of a tab. */
export type WorkspaceTabLaunchDestination =
  | { kind: "open"; paneId?: string }
  | { kind: "replace"; tabId: string };

/** A command's request to create a terminal and where its tab goes. */
export interface WorkspaceTerminalCreateRequest {
  profile?: TerminalProfile;
  destination: WorkspaceTabLaunchDestination;
}

/** A terminal the daemon created. */
export type WorkspaceCreatedTerminal = NonNullable<CreateTerminalResponse["payload"]["terminal"]>;

/** Where a terminal create lands: the host, workspace and directory the request was made for. */
export interface WorkspaceTerminalTarget {
  serverId: string;
  workspaceId: string;
  directory: string;
}

/** Outcome of asking the daemon to create a terminal. */
export type WorkspaceTerminalCreateResult =
  | { kind: "created"; terminal: WorkspaceCreatedTerminal }
  | { kind: "inUse" }
  | { kind: "connectionLost" }
  | { kind: "failed"; reason: string }
  | { kind: "empty" };

/** What the user is told about a terminal create that cannot run or failed. */
export type WorkspaceTerminalNotice =
  | { kind: "directoryUnavailable" }
  | { kind: "failed"; reason: string };

/** A script as the daemon reports it on the workspace descriptor. */
export type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

/** The script list of a workspace, addressed by host and workspace. */
export interface WorkspaceScriptsTarget {
  serverId: string;
  workspaceId: string;
}

/** The terminal list of a workspace as the screen cached it, so a script launch can refresh it. */
export interface WorkspaceTerminalListTarget extends WorkspaceScriptsTarget {
  directory: string | null;
}

/** The tab a rename addresses: a terminal of the workspace, or an agent of the host. */
export type WorkspaceRenameSubject = Extract<WorkspaceTabTarget, { kind: "terminal" | "agent" }>;

/** A rename, addressed by host and workspace so it never lands on another workspace's tab. */
export type WorkspaceRenameTarget = WorkspaceTerminalListTarget & {
  subject: WorkspaceRenameSubject;
};

export type WorkspaceExplorerView = "files" | "changes";

export type WorkspaceCopySubject =
  | "agentId"
  | "terminalId"
  | "resumeCommand"
  | "workspacePath"
  | "branchName";

/** What a copy command did, for the host to tell the user. */
export type WorkspaceCopyOutcome =
  | { kind: "copied"; subject: WorkspaceCopySubject }
  | {
      kind: "unavailable";
      subject: "resumeSession" | "resumeCommand" | "workspacePath" | "branchName";
    }
  | { kind: "failed" };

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
  /** Tells the user how a copy command ended. */
  reportCopy(outcome: WorkspaceCopyOutcome): void;
  clipboard: { copy(text: string): Promise<void> };
  /** The provider session an agent on `serverId` can be resumed from, or null when it has none. */
  agents: {
    resumeSource(serverId: string, agentId: string): { provider: string; sessionId: string } | null;
  };
  terminals: {
    /**
     * Whether the host accepts a client-chosen `terminalId` on `create_terminal_request`.
     * COMPAT(terminalCreateWithId): added in v0.23.0, remove after 2027-06-26 once all hosts support it.
     */
    supportsClientId(serverId: string): boolean;
    /**
     * Creates a terminal in `target.directory`, optionally with a client-chosen `terminalId`
     * and/or launch profile.
     */
    create(
      input: WorkspaceTerminalTarget & { terminalId?: string; profile?: TerminalProfile },
    ): Promise<WorkspaceTerminalCreateResult>;
    /** Adds a created terminal to the cached terminal list of `target.directory` and refreshes it. */
    cacheCreated(input: WorkspaceTerminalTarget & { terminal: WorkspaceCreatedTerminal }): void;
    /** Reloads the terminal list for a workspace when a terminal may already exist on the host. */
    refreshTerminals(target: WorkspaceTerminalListTarget): void;
    /** Stops a terminal. Rejects with an Error whose message is ready to show the user. */
    kill(input: { serverId: string; terminalId: string }): Promise<void>;
    /** Tells the user how a terminal create failed. */
    notify(notice: WorkspaceTerminalNotice): void;
  };
  /**
   * Script and tunnel operations on the daemon. Every method that returns a promise rejects with
   * an Error whose message is ready to show the user.
   */
  scripts: {
    /** Starts a script and returns the terminal it runs in, when the daemon reports one. */
    start(input: WorkspaceScriptsTarget & { scriptName: string }): Promise<{
      terminalId: string | null;
    }>;
    /** Stops a script by killing its terminal. A script without a terminal cannot be stopped. */
    stop(input: { serverId: string; scriptName: string; terminalId: string | null }): Promise<void>;
    openTunnel(
      input: WorkspaceScriptsTarget & { scriptName: string; providerId: string },
    ): Promise<void>;
    closeTunnel(input: WorkspaceScriptsTarget & { scriptName: string }): Promise<void>;
    /** Reloads the terminal list, which gains the terminal a script just started. */
    refreshTerminals(target: WorkspaceTerminalListTarget): void;
    /** Tells the user an operation failed. */
    notifyFailure(message: string): void;
  };
  renames: {
    /** The title the subject has now, or "" when the host does not know it. */
    currentTitle(target: WorkspaceRenameTarget): string;
    /**
     * Renames the subject and refreshes the lists that show its title. Rejects with an Error whose
     * message is ready to show the user.
     */
    rename(input: WorkspaceRenameTarget & { title: string }): Promise<void>;
  };
  browsers: {
    /** Browser tabs exist only where the host embeds a browser. */
    isSupported(): boolean;
    /** Creates a browser and returns its id. A `sourceBrowserId` inherits that browser's profile. */
    create(input?: { url?: string; sourceBrowserId?: string }): string;
  };
  /** Explorer sidebar visibility and navigation. */
  explorer: {
    toggle(input: ExplorerSidebarCommand): void;
    openView(input: ExplorerSidebarQuery & { view: WorkspaceExplorerView }): void;
  };
  /** Opens a target in the main area or beside it, according to the user's preference. */
  openTarget: {
    preferred(input: OpenPreferredWorkspaceTargetInput): string | null;
    beside(input: OpenWorkspaceTargetInput): string | null;
    /** Like `preferred`, reusing the destination pane's unmodified preview tab. */
    preview(input: OpenPreferredWorkspacePreviewInput): string | null;
  };
}

/**
 * Facts and capabilities owned by hooks of the mounted workspace screen. The screen binds them
 * with `WorkspaceScreenModel.bindScreen`, and commands read them when they run, never earlier.
 */
export interface WorkspaceScreenLive {
  directory: string | null;
  branchName: string | null;
  providers: ProviderCommandProviders;
  openInSidePane: OpenInSidePanePreferences;
}

/** What a command group needs from the model that builds it. */
export interface WorkspaceCommandContext {
  workspaceKey: string;
  serverId: string;
  host: WorkspaceHostPort;
  commands: Pick<WorkspaceCommands, "tabs" | "panes">;
  pendingCreations: Pick<PendingCreations, "start" | "get" | "cancel">;
  live(): WorkspaceScreenLive | null;
}
