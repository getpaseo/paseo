import type { ActionDeclined, ActionHandler, ActionInvocation } from "@/actions";
import type { PullRequestOpenLocation } from "@/hooks/use-settings";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { toggleDesktopSidebarsWithCheckoutIntent } from "@/utils/desktop-sidebar-toggle";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type {
  PaneDirection,
  WorkspaceCommands,
  WorkspacePaneCommands,
  WorkspaceTabCommands,
} from "@/workspace/screen-model";

type ActionResult = ReturnType<ActionHandler>;

const DECLINED: ActionDeclined = { handled: false };

/** What the actions reach outside the model's commands: stores, dialogs and screen-owned callbacks. */
export interface WorkspaceActionHost {
  /** The tab that shows now: the top sheet's tab, else the focused pane's active tab. */
  readFocusedTabId(): string | null;
  openPullRequest(input: { isCompact: boolean; destination: PullRequestOpenLocation }): void;
  openTargetBeside(target: WorkspaceTabTarget): void;
  toggleFocusMode(): void;
  sidebars: {
    isAgentListOpen(): boolean;
    isExplorerOpen(): boolean;
    openAgentList(): void;
    closeAgentList(): void;
  };
  /** Whether the closed-tab history has a tab to bring back. */
  canReopenClosedTab(): boolean;
  openSetupTab(): void;
  renameTab(descriptor: WorkspaceTabDescriptor): void;
  reloadAgent(agentId: string): Promise<void>;
  copyFilePath(path: string): Promise<unknown>;
  revealFileInFiles(path: string): Promise<unknown>;
}

/** The commands the actions run: a slice of `WorkspaceCommands`, so a fake stays small and typed. */
export interface WorkspaceActionCommands {
  tabs: Pick<
    WorkspaceTabCommands,
    | "open"
    | "openNewTab"
    | "reveal"
    | "close"
    | "closeOthers"
    | "closeToLeft"
    | "closeToRight"
    | "reopenClosed"
  >;
  panes: Pick<
    WorkspacePaneCommands,
    "focusAdjacent" | "moveActiveTabAdjacent" | "splitEmpty" | "close"
  >;
  create: Pick<WorkspaceCommands["create"], "draft" | "terminal" | "browser">;
  explorer: WorkspaceCommands["explorer"];
  copy: Pick<WorkspaceCommands["copy"], "agentId" | "terminalId" | "resumeCommand" | "sessionFile">;
}

/** The render-time facts the actions read when they fire. */
export interface WorkspaceActionContext {
  commands: WorkspaceActionCommands;
  host: WorkspaceActionHost;
  focusedPane: WorkspacePaneState;
  isCompact: boolean;
  isGitCheckout: boolean;
  showWorkspaceSetup: boolean;
  pullRequestOpenLocation: PullRequestOpenLocation;
}

type WorkspaceActionHandler = (
  ctx: WorkspaceActionContext,
  invocation: ActionInvocation,
) => ActionResult;

const PANEL_TAB_TARGETS = {
  pullRequest: { kind: "pull_request" },
} as const satisfies Record<string, WorkspaceTabTarget>;

function openExplorerView(view: "changes" | "files"): WorkspaceActionHandler {
  return ({ commands, isCompact }) => {
    commands.explorer.openView(view, { isCompact });
  };
}

const openPullRequestInConfiguredPlace: WorkspaceActionHandler = ({
  host,
  isCompact,
  pullRequestOpenLocation,
}) => {
  host.openPullRequest({ isCompact, destination: pullRequestOpenLocation });
};

const openPullRequestBeside: WorkspaceActionHandler = ({ host }) => {
  host.openTargetBeside(PANEL_TAB_TARGETS.pullRequest);
};

const openPullRequestInFocusedPane: WorkspaceActionHandler = ({ commands, focusedPane }) => {
  const focusedPaneId = focusedPane.pane?.id;
  commands.tabs.open(
    PANEL_TAB_TARGETS.pullRequest,
    focusedPaneId ? { placement: { mode: "pane", paneId: focusedPaneId } } : undefined,
  );
};

const PANE_DIRECTIONS: readonly PaneDirection[] = ["left", "right", "up", "down"];

function paneDirectionActions(
  prefix: string,
  run: (ctx: WorkspaceActionContext, direction: PaneDirection) => void,
): Record<string, WorkspaceActionHandler> {
  return Object.fromEntries(
    PANE_DIRECTIONS.map((direction) => [`${prefix}.${direction}`, (ctx) => run(ctx, direction)]),
  );
}

function splitFocusedPane(position: "right" | "bottom"): WorkspaceActionHandler {
  return ({ commands, focusedPane }) => {
    if (!focusedPane.pane) return;
    commands.panes.splitEmpty({ targetPaneId: focusedPane.pane.id, position });
  };
}

function closeTabsAround(
  close: (commands: WorkspaceActionCommands, tabId: string) => Promise<void>,
): WorkspaceActionHandler {
  return ({ commands, host }) => {
    const currentTabId = host.readFocusedTabId();
    if (!currentTabId) return;
    void close(commands, currentTabId);
  };
}

function activeAgentId({ focusedPane }: WorkspaceActionContext): string | null {
  const target = focusedPane.activeTab?.descriptor.target;
  return target?.kind === "agent" ? target.agentId : null;
}

function activeFilePath({ focusedPane }: WorkspaceActionContext): string | null {
  const target = focusedPane.activeTab?.descriptor.target;
  return target?.kind === "file" ? target.path : null;
}

function toggleBothSidebars({ commands, host, isCompact }: WorkspaceActionContext): void {
  toggleDesktopSidebarsWithCheckoutIntent({
    isAgentListOpen: host.sidebars.isAgentListOpen(),
    isExplorerOpen: host.sidebars.isExplorerOpen(),
    openAgentList: host.sidebars.openAgentList,
    closeAgentList: host.sidebars.closeAgentList,
    toggleExplorer: () => commands.explorer.toggle({ isCompact }),
  });
}

/**
 * Every workspace action id and the command it runs.
 */
const ALWAYS_AVAILABLE_ACTIONS: Readonly<Record<string, WorkspaceActionHandler>> = {
  "paseo/workspace.terminal.new": ({ commands }) => {
    commands.create.terminal();
  },
  "paseo/workspace.tab.menu.open": ({ commands, focusedPane }) => {
    commands.tabs.openNewTab({ paneId: focusedPane.pane?.id });
  },
  "paseo/workspace.tab.close-current": ({ commands, host }) => {
    const currentTabId = host.readFocusedTabId();
    if (currentTabId) {
      void commands.tabs.close(currentTabId);
    }
  },
  "paseo/workspace.tab.navigate.index": ({ commands, focusedPane }, invocation) => {
    if (invocation.index === undefined) return DECLINED;
    const next = focusedPane.tabs[invocation.index - 1]?.descriptor ?? null;
    if (next?.tabId) {
      commands.tabs.reveal(next.tabId);
    }
  },
  "paseo/workspace.tab.previous": (ctx) => revealAdjacentTab(ctx, -1),
  "paseo/workspace.tab.next": (ctx) => revealAdjacentTab(ctx, 1),

  "paseo/workspace.tab.target.agent": ({ commands, focusedPane }) => {
    commands.create.draft({ paneId: focusedPane.pane?.id });
  },
  "paseo/workspace.tab.target.browser": ({ commands, focusedPane }) => {
    commands.create.browser({ paneId: focusedPane.pane?.id });
  },
  "paseo/workspace.tab.target.changes": ({ commands, isGitCheckout, isCompact }) => {
    if (isGitCheckout) {
      commands.explorer.openView("changes", { isCompact });
    }
  },
  "paseo/workspace.tab.target.files": ({ commands, isCompact }) => {
    commands.explorer.openView("files", { isCompact });
  },

  "paseo/workspace.tab.open.changes": openExplorerView("changes"),
  "paseo/workspace.tab.open.files": openExplorerView("files"),
  "paseo/workspace.tab.open.pull-request": openPullRequestInConfiguredPlace,
  "paseo/workspace.tab.open.pull-request.side-pane": openPullRequestBeside,
  "paseo/workspace.tab.open.pull-request.focused-pane": openPullRequestInFocusedPane,

  "paseo/workspace.tab.rename-current": ({ focusedPane, host }) => {
    const descriptor = focusedPane.activeTab?.descriptor;
    if (descriptor) host.renameTab(descriptor);
  },
  "paseo/workspace.tab.reload-current": (ctx) => {
    const agentId = activeAgentId(ctx);
    if (agentId) void ctx.host.reloadAgent(agentId);
  },
  "paseo/workspace.tab.copy-resume-command": (ctx) => {
    const agentId = activeAgentId(ctx);
    if (agentId) void ctx.commands.copy.resumeCommand(agentId);
  },
  "paseo/workspace.tab.copy-session-file": (ctx) => {
    const agentId = activeAgentId(ctx);
    if (!agentId) return DECLINED;
    void ctx.commands.copy.sessionFile(agentId);
  },
  "paseo/workspace.tab.copy-id": ({ commands, focusedPane }) => {
    const target = focusedPane.activeTab?.descriptor.target;
    if (target?.kind === "agent") void commands.copy.agentId(target.agentId);
    if (target?.kind === "terminal") void commands.copy.terminalId(target.terminalId);
  },

  "paseo/workspace.tab.copy-file-path": (ctx) => {
    const path = activeFilePath(ctx);
    if (path !== null) void ctx.host.copyFilePath(path);
  },
  "paseo/workspace.tab.reveal-in-files": (ctx) => {
    const path = activeFilePath(ctx);
    if (path !== null) void ctx.host.revealFileInFiles(path);
  },

  "paseo/workspace.tab.close-left": closeTabsAround((commands, id) =>
    commands.tabs.closeToLeft(id),
  ),
  "paseo/workspace.tab.close-right": closeTabsAround((commands, id) =>
    commands.tabs.closeToRight(id),
  ),
  "paseo/workspace.tab.close-others": closeTabsAround((commands, id) =>
    commands.tabs.closeOthers(id),
  ),

  "paseo/workspace.pane.split.right": splitFocusedPane("right"),
  "paseo/workspace.pane.split.down": splitFocusedPane("bottom"),
  "paseo/workspace.pane.close": ({ commands, focusedPane }) => {
    if (focusedPane.pane) void commands.panes.close(focusedPane.pane.id);
  },
  ...paneDirectionActions("paseo/workspace.pane.focus", ({ commands }, direction) => {
    commands.panes.focusAdjacent(direction);
  }),
  ...paneDirectionActions("paseo/workspace.pane.move-tab", ({ commands }, direction) => {
    commands.panes.moveActiveTabAdjacent(direction);
  }),
  "paseo/workspace.focus.toggle": ({ host }) => {
    host.toggleFocusMode();
  },

  "paseo/sidebar.toggle.right": ({ commands, isCompact }) => {
    commands.explorer.toggle({ isCompact });
  },
  "paseo/sidebar.toggle.both": toggleBothSidebars,
};

const SETUP_ACTIONS: Readonly<Record<string, WorkspaceActionHandler>> = {
  "paseo/workspace.setup.show": ({ host }) => {
    host.openSetupTab();
  },
};

const REOPEN_CLOSED_ACTIONS: Readonly<Record<string, WorkspaceActionHandler>> = {
  "paseo/workspace.tab.reopen-closed": ({ commands }) => commands.tabs.reopenClosed(),
};

function revealAdjacentTab({ commands, focusedPane }: WorkspaceActionContext, delta: 1 | -1): void {
  const { tabs, activeTabId } = focusedPane;
  if (tabs.length === 0) return;
  const currentIndex = tabs.findIndex((tab) => tab.descriptor.tabId === activeTabId);
  const fromIndex = currentIndex >= 0 ? currentIndex : 0;
  const nextIndex = (fromIndex + delta + tabs.length) % tabs.length;
  const next = tabs[nextIndex]?.descriptor ?? null;
  if (next?.tabId) {
    commands.tabs.reveal(next.tabId);
  }
}

interface ActionBatch {
  readonly handlers: Readonly<Record<string, WorkspaceActionHandler>>;
  readonly isAvailable: (ctx: WorkspaceActionContext) => boolean;
}

const ACTION_BATCHES: readonly ActionBatch[] = [
  { handlers: ALWAYS_AVAILABLE_ACTIONS, isAvailable: () => true },
  // The same predicate as the header menu item, so the Command Center never lists a Show setup
  // entry the menu would hide.
  { handlers: SETUP_ACTIONS, isAvailable: (ctx) => ctx.showWorkspaceSetup },
  { handlers: REOPEN_CLOSED_ACTIONS, isAvailable: (ctx) => ctx.host.canReopenClosedTab() },
];

const HANDLERS: Readonly<Record<string, WorkspaceActionHandler>> = Object.assign(
  {},
  ...ACTION_BATCHES.map((batch) => batch.handlers),
);

/**
 * Handlers register per group. The registry hides an action with no handler from badges and the
 * Command Center, so an action with nothing to do sits in a group gated on that.
 */
export interface WorkspaceActionGroup {
  readonly actionIds: readonly string[];
  readonly isAvailable: (ctx: WorkspaceActionContext) => boolean;
}

export const WORKSPACE_ACTION_GROUPS: readonly WorkspaceActionGroup[] = ACTION_BATCHES.map(
  (batch) => ({ actionIds: Object.keys(batch.handlers), isAvailable: batch.isAvailable }),
);

/** Runs the command behind `invocation.actionId`, or declines an id this table does not own. */
export function dispatchWorkspaceAction(
  ctx: WorkspaceActionContext,
  invocation: ActionInvocation,
): ActionResult {
  const handler = HANDLERS[invocation.actionId];
  if (!handler) return DECLINED;
  return handler(ctx, invocation);
}
