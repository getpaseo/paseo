import { describe, expect, it } from "vitest";
import type { ActionInvocation } from "@/actions";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceCommands } from "@/workspace/screen-model";
import {
  dispatchWorkspaceAction,
  WORKSPACE_ACTION_GROUPS,
  type WorkspaceActionContext,
  type WorkspaceActionHost,
} from "./dispatch";

interface Call {
  name: string;
  args: unknown[];
}

/** Records `commands.<group>.<method>(...args)` as one call, so a test reads what ran and with what. */
function recordCommands(calls: Call[]): WorkspaceCommands {
  const group = (groupName: string) =>
    new Proxy(
      {},
      {
        get:
          (_target, method: string) =>
          (...args: unknown[]) => {
            calls.push({ name: `${groupName}.${method}`, args });
            return Promise.resolve();
          },
      },
    );
  return {
    tabs: group("tabs"),
    panes: group("panes"),
    create: group("create"),
    files: group("files"),
    explorer: group("explorer"),
    copy: group("copy"),
  } as unknown as WorkspaceCommands;
}

function tab(tabId: string, target: WorkspaceTabTarget): WorkspaceTabDescriptor {
  return { key: tabId, tabId, kind: target.kind, target };
}

const FILE_TAB = tab("file-1", { kind: "file", path: "src/a.ts" });
const AGENT_TAB = tab("agent-1", { kind: "agent", agentId: "agent-a" });
const TERMINAL_TAB = tab("term-1", { kind: "terminal", terminalId: "term-a" });

function paneState(input: {
  paneId: string | null;
  tabs: WorkspaceTabDescriptor[];
  activeTabId: string | null;
}): WorkspacePaneState {
  const tabs = input.tabs.map((descriptor) => ({ descriptor }));
  return {
    pane: input.paneId ? { id: input.paneId, tabIds: [], focusedTabId: null } : null,
    tabs,
    focusedTabId: input.activeTabId,
    activeTabId: input.activeTabId,
    activeTab: tabs.find((entry) => entry.descriptor.tabId === input.activeTabId) ?? null,
  };
}

function groupOf(actionId: string) {
  return WORKSPACE_ACTION_GROUPS.find((entry) => entry.actionIds.includes(actionId));
}

function setup(overrides: Partial<WorkspaceActionContext> = {}) {
  const calls: Call[] = [];
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
    };
  const sidebarState = { agentList: true, explorer: true };
  const host: WorkspaceActionHost = {
    readFocusedTabId: () => "focused-tab",
    canReopenClosedTab: () => true,
    openPullRequest: record("host.openPullRequest"),
    openTargetBeside: record("host.openTargetBeside"),
    toggleFocusMode: record("host.toggleFocusMode"),
    sidebars: {
      isAgentListOpen: () => sidebarState.agentList,
      isExplorerOpen: () => sidebarState.explorer,
      openAgentList: record("host.openAgentList"),
      closeAgentList: record("host.closeAgentList"),
    },
    openSetupTab: record("host.openSetupTab"),
    renameTab: record("host.renameTab"),
    reloadAgent: async (...args) => {
      calls.push({ name: "host.reloadAgent", args });
    },
    copyFilePath: async (...args) => {
      calls.push({ name: "host.copyFilePath", args });
    },
    revealFileInFiles: async (...args) => {
      calls.push({ name: "host.revealFileInFiles", args });
    },
  };
  const ctx: WorkspaceActionContext = {
    commands: recordCommands(calls),
    host,
    focusedPane: paneState({
      paneId: "pane-1",
      tabs: [FILE_TAB, AGENT_TAB, TERMINAL_TAB],
      activeTabId: "agent-1",
    }),
    isCompact: false,
    isGitCheckout: true,
    showWorkspaceSetup: true,
    pullRequestOpenLocation: "explorer",
    ...overrides,
  };
  function run(actionId: string, extra: Partial<ActionInvocation> = {}) {
    calls.length = 0;
    const result = dispatchWorkspaceAction(ctx, { actionId, owner: null, ...extra });
    return { result, calls: [...calls] };
  }
  return { ctx, run, sidebarState };
}

describe("workspace actions", () => {
  it("registers every workspace action once, and gates only setup and reopen-closed", () => {
    const ids = WORKSPACE_ACTION_GROUPS.flatMap((group) => group.actionIds);
    expect(new Set(ids).size).toBe(ids.length);
    expect(WORKSPACE_ACTION_GROUPS.map((group) => group.actionIds.length)).toEqual([
      ids.length - 2,
      1,
      1,
    ]);
    const { run } = setup();
    for (const id of ids) {
      // Every id is owned: a declined result means the table lost its handler.
      expect(run(id, { index: 1 }).result).not.toEqual({ handled: false });
    }
  });

  it("declines an action id it does not own", () => {
    expect(setup().run("paseo/workspace.nope").result).toEqual({ handled: false });
  });

  describe("tabs", () => {
    it("creates a terminal and opens the new-tab menu in the focused pane", () => {
      const { run } = setup();
      expect(run("paseo/workspace.terminal.new").calls).toEqual([
        { name: "create.terminal", args: [] },
      ]);
      expect(run("paseo/workspace.tab.menu.open").calls).toEqual([
        { name: "tabs.openNewTab", args: [{ paneId: "pane-1" }] },
      ]);
    });

    it("closes the focused tab, and does nothing with none", () => {
      const { ctx, run } = setup();
      expect(run("paseo/workspace.tab.close-current").calls).toEqual([
        { name: "tabs.close", args: ["focused-tab"] },
      ]);
      ctx.host.readFocusedTabId = () => null;
      expect(run("paseo/workspace.tab.close-current").calls).toEqual([]);
    });

    it.each([
      ["paseo/workspace.tab.close-left", "tabs.closeToLeft"],
      ["paseo/workspace.tab.close-right", "tabs.closeToRight"],
      ["paseo/workspace.tab.close-others", "tabs.closeOthers"],
    ])("%s closes around the focused tab", (actionId, command) => {
      const { ctx, run } = setup();
      expect(run(actionId).calls).toEqual([{ name: command, args: ["focused-tab"] }]);
      ctx.host.readFocusedTabId = () => null;
      expect(run(actionId).calls).toEqual([]);
    });

    it("reveals the tab at a one-based index and declines a missing index", () => {
      const { run } = setup();
      expect(run("paseo/workspace.tab.navigate.index", { index: 3 }).calls).toEqual([
        { name: "tabs.reveal", args: ["term-1"] },
      ]);
      expect(run("paseo/workspace.tab.navigate.index", { index: 9 }).calls).toEqual([]);
      expect(run("paseo/workspace.tab.navigate.index").result).toEqual({ handled: false });
    });

    it("cycles to the next and previous tab, wrapping at either end", () => {
      const { ctx, run } = setup();
      expect(run("paseo/workspace.tab.next").calls).toEqual([
        { name: "tabs.reveal", args: ["term-1"] },
      ]);
      expect(run("paseo/workspace.tab.previous").calls).toEqual([
        { name: "tabs.reveal", args: ["file-1"] },
      ]);
      ctx.focusedPane = paneState({
        paneId: "pane-1",
        tabs: [FILE_TAB, AGENT_TAB, TERMINAL_TAB],
        activeTabId: "file-1",
      });
      expect(run("paseo/workspace.tab.previous").calls).toEqual([
        { name: "tabs.reveal", args: ["term-1"] },
      ]);
      ctx.focusedPane = paneState({
        paneId: "pane-1",
        tabs: [FILE_TAB, AGENT_TAB, TERMINAL_TAB],
        activeTabId: null,
      });
      expect(run("paseo/workspace.tab.next").calls).toEqual([
        { name: "tabs.reveal", args: ["agent-1"] },
      ]);
      ctx.focusedPane = paneState({ paneId: "pane-1", tabs: [], activeTabId: null });
      expect(run("paseo/workspace.tab.next").calls).toEqual([]);
    });

    it("reopens the last closed tab", () => {
      expect(setup().run("paseo/workspace.tab.reopen-closed").calls).toEqual([
        { name: "tabs.reopenClosed", args: [] },
      ]);
    });
  });

  describe("direct targets", () => {
    it("creates a draft and a browser in the focused pane", () => {
      const { run } = setup();
      expect(run("paseo/workspace.tab.target.agent").calls).toEqual([
        { name: "create.draft", args: [{ paneId: "pane-1" }] },
      ]);
      expect(run("paseo/workspace.tab.target.browser").calls).toEqual([
        { name: "create.browser", args: [{ paneId: "pane-1" }] },
      ]);
    });

    it("opens Changes only in a git checkout and Files always, with the form factor", () => {
      const { ctx, run } = setup({ isCompact: true });
      expect(run("paseo/workspace.tab.target.changes").calls).toEqual([
        { name: "explorer.openView", args: ["changes", { isCompact: true }] },
      ]);
      expect(run("paseo/workspace.tab.target.files").calls).toEqual([
        { name: "explorer.openView", args: ["files", { isCompact: true }] },
      ]);
      ctx.isGitCheckout = false;
      expect(run("paseo/workspace.tab.target.changes").calls).toEqual([]);
      expect(run("paseo/workspace.tab.target.files").calls).toHaveLength(1);
    });
  });

  describe("panel opens", () => {
    it("opens supporting views in the explorer and the pull request at its configured place", () => {
      const { run } = setup({ isCompact: true, pullRequestOpenLocation: "side" });
      expect(run("paseo/workspace.tab.open.changes").calls).toEqual([
        { name: "explorer.openView", args: ["changes", { isCompact: true }] },
      ]);
      expect(run("paseo/workspace.tab.open.files").calls).toEqual([
        { name: "explorer.openView", args: ["files", { isCompact: true }] },
      ]);
      expect(run("paseo/workspace.tab.open.pull-request").calls).toEqual([
        {
          name: "host.openPullRequest",
          args: [{ isCompact: true, destination: "side" }],
        },
      ]);
    });

    it("opens the pull request beside, or in the focused pane", () => {
      const { ctx, run } = setup();
      expect(run("paseo/workspace.tab.open.pull-request.side-pane").calls).toEqual([
        { name: "host.openTargetBeside", args: [{ kind: "pull_request" }] },
      ]);
      expect(run("paseo/workspace.tab.open.pull-request.focused-pane").calls).toEqual([
        {
          name: "tabs.open",
          args: [{ kind: "pull_request" }, { placement: { mode: "pane", paneId: "pane-1" } }],
        },
      ]);
      ctx.focusedPane = paneState({ paneId: null, tabs: [], activeTabId: null });
      expect(run("paseo/workspace.tab.open.pull-request.focused-pane").calls).toEqual([
        { name: "tabs.open", args: [{ kind: "pull_request" }, undefined] },
      ]);
    });
  });

  describe("current tab", () => {
    it("renames the active tab", () => {
      const { run } = setup();
      expect(run("paseo/workspace.tab.rename-current").calls).toEqual([
        { name: "host.renameTab", args: [AGENT_TAB] },
      ]);
    });

    it("reloads and copies the active agent, and ignores other tab kinds", () => {
      const { ctx, run } = setup();
      expect(run("paseo/workspace.tab.reload-current").calls).toEqual([
        { name: "host.reloadAgent", args: ["agent-a"] },
      ]);
      expect(run("paseo/workspace.tab.copy-resume-command").calls).toEqual([
        { name: "copy.resumeCommand", args: ["agent-a"] },
      ]);
      expect(run("paseo/workspace.tab.copy-id").calls).toEqual([
        { name: "copy.agentId", args: ["agent-a"] },
      ]);
      ctx.focusedPane = paneState({
        paneId: "pane-1",
        tabs: [TERMINAL_TAB],
        activeTabId: "term-1",
      });
      expect(run("paseo/workspace.tab.reload-current").calls).toEqual([]);
      expect(run("paseo/workspace.tab.copy-resume-command").calls).toEqual([]);
      expect(run("paseo/workspace.tab.copy-id").calls).toEqual([
        { name: "copy.terminalId", args: ["term-a"] },
      ]);
    });

    it("copies and reveals the active file's path, and ignores other tab kinds", () => {
      const { ctx, run } = setup();
      ctx.focusedPane = paneState({ paneId: "pane-1", tabs: [FILE_TAB], activeTabId: "file-1" });
      expect(run("paseo/workspace.tab.copy-file-path").calls).toEqual([
        { name: "host.copyFilePath", args: ["src/a.ts"] },
      ]);
      expect(run("paseo/workspace.tab.reveal-in-files").calls).toEqual([
        { name: "host.revealFileInFiles", args: ["src/a.ts"] },
      ]);
      ctx.focusedPane = paneState({ paneId: "pane-1", tabs: [AGENT_TAB], activeTabId: "agent-1" });
      expect(run("paseo/workspace.tab.copy-file-path").calls).toEqual([]);
      expect(run("paseo/workspace.tab.reveal-in-files").calls).toEqual([]);
    });

    it("does nothing without an active tab", () => {
      const { ctx, run } = setup();
      ctx.focusedPane = paneState({ paneId: "pane-1", tabs: [], activeTabId: null });
      for (const id of [
        "paseo/workspace.tab.rename-current",
        "paseo/workspace.tab.reload-current",
        "paseo/workspace.tab.copy-id",
        "paseo/workspace.tab.copy-file-path",
      ]) {
        expect(run(id).calls).toEqual([]);
      }
    });
  });

  describe("panes", () => {
    it.each(["left", "right", "up", "down"])("moves focus and the active tab %s", (direction) => {
      const { run } = setup();
      expect(run(`paseo/workspace.pane.focus.${direction}`).calls).toEqual([
        { name: "panes.focusAdjacent", args: [direction] },
      ]);
      expect(run(`paseo/workspace.pane.move-tab.${direction}`).calls).toEqual([
        { name: "panes.moveActiveTabAdjacent", args: [direction] },
      ]);
    });

    it("splits and closes the focused pane, and does nothing without one", () => {
      const { ctx, run } = setup();
      expect(run("paseo/workspace.pane.split.right").calls).toEqual([
        { name: "panes.splitEmpty", args: [{ targetPaneId: "pane-1", position: "right" }] },
      ]);
      expect(run("paseo/workspace.pane.split.down").calls).toEqual([
        { name: "panes.splitEmpty", args: [{ targetPaneId: "pane-1", position: "bottom" }] },
      ]);
      expect(run("paseo/workspace.pane.close").calls).toEqual([
        { name: "panes.close", args: ["pane-1"] },
      ]);
      ctx.focusedPane = paneState({ paneId: null, tabs: [], activeTabId: null });
      expect(run("paseo/workspace.pane.split.right").calls).toEqual([]);
      expect(run("paseo/workspace.pane.split.down").calls).toEqual([]);
      expect(run("paseo/workspace.pane.close").calls).toEqual([]);
      expect(run("paseo/workspace.pane.focus.left").calls).toHaveLength(1);
    });

    it("toggles focus mode", () => {
      expect(setup().run("paseo/workspace.focus.toggle").calls).toEqual([
        { name: "host.toggleFocusMode", args: [] },
      ]);
    });
  });

  describe("sidebars", () => {
    it("toggles the explorer with the form factor", () => {
      expect(setup({ isCompact: true }).run("paseo/sidebar.toggle.right").calls).toEqual([
        { name: "explorer.toggle", args: [{ isCompact: true }] },
      ]);
    });

    it("collapses both when any is open and restores both when none is", () => {
      const { run, sidebarState } = setup();
      expect(run("paseo/sidebar.toggle.both").calls).toEqual([
        { name: "host.closeAgentList", args: [] },
        { name: "explorer.toggle", args: [{ isCompact: false }] },
      ]);
      sidebarState.agentList = false;
      expect(run("paseo/sidebar.toggle.both").calls).toEqual([
        { name: "explorer.toggle", args: [{ isCompact: false }] },
      ]);
      sidebarState.explorer = false;
      expect(run("paseo/sidebar.toggle.both").calls).toEqual([
        { name: "host.openAgentList", args: [] },
        { name: "explorer.toggle", args: [{ isCompact: false }] },
      ]);
    });
  });

  describe("gated actions", () => {
    it("shows setup only while the workspace has a setup to show", () => {
      const { ctx, run } = setup();
      const group = groupOf("paseo/workspace.setup.show");
      expect(group?.isAvailable(ctx)).toBe(true);
      expect(run("paseo/workspace.setup.show").calls).toEqual([
        { name: "host.openSetupTab", args: [] },
      ]);
      expect(group?.isAvailable({ ...ctx, showWorkspaceSetup: false })).toBe(false);
    });

    it("reopens a closed tab only while one can be reopened", () => {
      const { ctx } = setup();
      const group = groupOf("paseo/workspace.tab.reopen-closed");
      expect(group?.isAvailable(ctx)).toBe(true);
      expect(
        group?.isAvailable({ ...ctx, host: { ...ctx.host, canReopenClosedTab: () => false } }),
      ).toBe(false);
    });

    it("leaves every other action always available", () => {
      const { ctx } = setup({ showWorkspaceSetup: false });
      expect(WORKSPACE_ACTION_GROUPS[0]?.isAvailable(ctx)).toBe(true);
    });
  });
});
