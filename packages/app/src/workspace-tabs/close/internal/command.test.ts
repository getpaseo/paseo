import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowserStore } from "@/desktop/browser/store";
import { setPanelInstanceAttributes } from "@/panels/panel-instance-attributes";
import {
  IDLE_ARCHIVE_DISPATCH_DELAY_MS,
  createAgentArchiveReconciler,
  type AgentArchiveDirectoryPort,
} from "@/runtime/agent-archive-reconciler";
import { AgentDirectoryReplica } from "@/runtime/directory-sync/agent-replica";
import { buildTerminalsQueryKey } from "@/screens/workspace/terminals/state";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  collectAllPanes,
  collectAllTabs,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { seedSessionHosts } from "@/test/seed-session";
import type { ConfirmDialogInput } from "@/utils/confirm-dialog";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { workspaceRef } from "@/workspace/ref";
import { createWorkspaceTabClose } from "./command";

const SERVER_ID = "server-close";
const WORKSPACE_ID = "workspace-1";
const WORKSPACE = workspaceRef(SERVER_ID, WORKSPACE_ID);
const WORKSPACE_KEY = WORKSPACE.key;
const TERMINALS_KEY = buildTerminalsQueryKey(SERVER_ID, "/repo", WORKSPACE_ID);

/** An in-memory daemon that records the requests a close makes. */
function createFakeDaemon() {
  const requests: unknown[][] = [];
  const daemon = {
    requests,
    killSucceeds: true,
    async killTerminal(terminalId: string) {
      requests.push(["killTerminal", terminalId]);
      return { terminalId, success: daemon.killSucceeds, requestId: "kill" };
    },
    async archiveAgent(agentId: string) {
      requests.push(["archiveAgent", agentId]);
      if (daemon.archivePromiseFactory) {
        await daemon.archivePromiseFactory([agentId]);
      }
      return { archivedAt: "2026-11-01T00:00:00.000Z" };
    },
    async updateAgent(agentId: string, updates: { labels?: Record<string, string> }) {
      requests.push(["updateAgent", agentId, Object.values(updates.labels ?? {})]);
    },
    missingAgentIds: new Set<string>(),
    refreshErrors: new Map<string, string>(),
    failedBulkAgentIds: new Set<string>(),
    supportsUnarchiveAgent: false,
    archivePromiseFactory: null as null | ((agentIds: string[]) => Promise<unknown>),
    async unarchiveAgent(agentId: string) {
      requests.push(["unarchiveAgent", agentId]);
      if (daemon.missingAgentIds.has(agentId)) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      const customError = daemon.refreshErrors.get(agentId);
      if (customError) {
        throw new Error(customError);
      }
    },
    async refreshAgent(agentId: string) {
      requests.push(["refreshAgent", agentId]);
      if (daemon.missingAgentIds.has(agentId)) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      const customError = daemon.refreshErrors.get(agentId);
      if (customError) {
        throw new Error(customError);
      }
      return { historyDiverged: false };
    },
    async closeItems(items: { agentIds?: string[]; terminalIds?: string[] }) {
      requests.push(["closeItems", items]);
      if (daemon.archivePromiseFactory && items.agentIds?.length) {
        await daemon.archivePromiseFactory(items.agentIds);
      }
      const archivedAgents = (items.agentIds ?? [])
        .filter((agentId) => !daemon.failedBulkAgentIds.has(agentId))
        .map((agentId) => ({ agentId, archivedAt: "2026-11-01T00:00:00.000Z" }));
      const failedAgents = (items.agentIds ?? [])
        .filter((agentId) => daemon.failedBulkAgentIds.has(agentId))
        .map((agentId) => ({ agentId, error: `Failed to archive ${agentId}` }));
      return {
        agents: archivedAgents,
        ...(failedAgents.length > 0 ? { failedAgents } : {}),
        terminals: [],
        requestId: "close-items",
      };
    },
  };
  return daemon;
}

/** A dialog the test answers, either ahead of time or while it is still open. */
function createFakeDialog() {
  const prompts: ConfirmDialogInput[] = [];
  const answers: Array<boolean | Promise<boolean>> = [];
  return {
    prompts,
    answer(...next: Array<boolean | Promise<boolean>>) {
      answers.push(...next);
    },
    async confirm(input: ConfirmDialogInput): Promise<boolean> {
      prompts.push(input);
      const next = answers.shift();
      if (next === undefined) throw new Error(`Unexpected prompt: ${input.title}`);
      return next;
    },
  };
}

let activeReplica: AgentDirectoryReplica | null = null;

function setup(setupOptions?: {
  pendingTerminals?: {
    has(workspaceKey: string, terminalId: string): boolean;
    cancel(workspaceKey: string, terminalId: string): void;
  };
}) {
  const daemon = createFakeDaemon();
  let currentDaemon = daemon;
  const dialog = createFakeDialog();
  const errors: string[] = [];
  const warnings: string[] = [];
  const toasts: Array<{
    count: number;
    dismissed: boolean;
    onUndo: () => void;
    onDismiss: () => void;
  }> = [];
  const queryClient = new QueryClient();
  let connected = true;
  useSessionStore
    .getState()
    .updateSessionClient(SERVER_ID, currentDaemon as unknown as DaemonClient);
  const replica = new AgentDirectoryReplica(SERVER_ID, () => undefined);
  activeReplica = replica;
  const directoryPort: AgentArchiveDirectoryPort = {
    getObservedAgent: (agentId) => replica.getObservedAgent(agentId),
    getObservedArchiveState: (agentId) => replica.getObservedArchiveState(agentId),
    setAgentArchiveOverlay: (agentId, overlay) => replica.setArchiveOverlay(agentId, overlay),
    commitObservedAgentArchived: (agentId, archivedAt) =>
      replica.commitObservedArchived(agentId, archivedAt),
    commitObservedAgentActive: (agentId, fallbackAgent) =>
      replica.commitObservedActive(agentId, fallbackAgent),
  };
  const reconciler = createAgentArchiveReconciler({
    getDirectory: (serverId) => (serverId === SERVER_ID ? directoryPort : undefined),
    getClient: () => (connected ? (currentDaemon as unknown as DaemonClient) : null),
    isConnected: () => connected,
    getServerInfo: () => ({ features: { unarchiveAgent: currentDaemon.supportsUnarchiveAgent } }),
    refreshDirectory: async () => undefined,
  });
  replica.setObservedChangeListener((agentIds) =>
    reconciler.onObservedAgentsChanged(SERVER_ID, agentIds),
  );
  const tabs = createWorkspaceTabClose({
    confirm: dialog.confirm,
    reportError: (message) => errors.push(message),
    reportWarning: (message) => warnings.push(message),
    getClient: () => (connected ? (currentDaemon as unknown as DaemonClient) : null),
    setAgentArchiveDesired: (serverId, agentId, desired, options) =>
      reconciler.setDesired(serverId, agentId, desired, options),
    setAgentArchiveDesiredBatch: (items, options) => reconciler.setDesiredBatch(items, options),
    isAgentArchiving: (serverId, agentId) => reconciler.isArchiving(serverId, agentId),
    showAgentArchivedToast: ({ count, onUndo, onDismiss }) => {
      const record = { count, dismissed: false, onUndo, onDismiss };
      toasts.push(record);
      return () => {
        record.dismissed = true;
      };
    },
    ...(setupOptions?.pendingTerminals ? { pendingTerminals: setupOptions.pendingTerminals } : {}),
    queryClient,
  });
  return {
    ...tabs,
    daemon,
    dialog,
    errors,
    warnings,
    toasts,
    queryClient,
    replica,
    reconciler,
    disconnect: () => {
      connected = false;
    },
    switchDaemon: () => {
      currentDaemon = createFakeDaemon();
      useSessionStore
        .getState()
        .updateSessionClient(SERVER_ID, currentDaemon as unknown as DaemonClient);
      return currentDaemon;
    },
  };
}

function open(target: WorkspaceTabTarget): string {
  const tabId = useWorkspaceLayoutStore
    .getState()
    .openTab({ workspaceKey: WORKSPACE_KEY, target, intent: "reveal" });
  if (!tabId) throw new Error("Tab did not open");
  return tabId;
}

function openTabIds(): string[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  return collectAllTabs(layout.root).map((tab) => tab.tabId);
}

function seedAgent(
  id: string,
  overrides: Partial<Agent> = {},
  replica?: AgentDirectoryReplica,
): void {
  const parentAgentId = overrides.parentAgentId ?? null;
  const agent: Agent = {
    serverId: SERVER_ID,
    id,
    provider: "codex",
    status: "idle",
    createdAt: new Date("2026-04-01T03:00:00.000Z"),
    updatedAt: new Date("2026-04-01T03:00:00.000Z"),
    lastUserMessageAt: null,
    lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: id,
    cwd: "/repo",
    workspaceId: WORKSPACE_ID,
    model: null,
    parentAgentId,
    labels: {
      ...(parentAgentId ? { [PARENT_AGENT_ID_LABEL]: parentAgentId } : {}),
      ...overrides.labels,
    },
    archivedAt: null,
    turn: { phase: "idle", cancellationRequestId: null },
    ...overrides,
    ...(overrides.labels || parentAgentId
      ? {
          labels: {
            ...(parentAgentId ? { [PARENT_AGENT_ID_LABEL]: parentAgentId } : {}),
            ...overrides.labels,
          },
        }
      : {}),
  };
  if (replica ?? activeReplica) {
    (replica ?? activeReplica)!.accept(agent);
    return;
  }
  useSessionStore
    .getState()
    .setAgents(SERVER_ID, (current) => new Map(current).set(agent.id, agent));
}

function setModified(tabId: string, suspendPendingSave?: () => () => void): void {
  setPanelInstanceAttributes(
    { workspace: WORKSPACE, tabId },
    { modified: true, suspendPendingSave },
  );
}

beforeEach(() => {
  useSessionStore.setState((state) => ({ ...state, sessions: {} }));
  seedSessionHosts([SERVER_ID]);
  useWorkspaceLayoutStore.setState({
    layoutMode: "split-panes",
    sheetsByWorkspace: {},
    layoutByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    sidePaneIdByWorkspace: {},
    hiddenAgentIdsByWorkspace: {},
    pinnedAgentIdsByWorkspace: {},
  });
});

afterEach(() => {
  activeReplica = null;
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  for (const tab of layout ? collectAllTabs(layout.root) : []) {
    setPanelInstanceAttributes({ workspace: WORKSPACE, tabId: tab.tabId }, { modified: false });
  }
  seedSessionHosts([]);
  useDraftStore.setState({ drafts: {} });
});

describe("closing a tab with no guard", () => {
  it("closes an unmodified file tab without asking or calling the daemon", async () => {
    const { closeTab, dialog, daemon } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    expect(daemon.requests).toEqual([]);
  });

  it("does nothing for a tab that is not open", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });

    await expect(closeTab(WORKSPACE_KEY, "missing")).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(dialog.prompts).toEqual([]);
  });
});

describe("closing a tab with unsaved work", () => {
  it("closes it once the user discards the changes", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });
    setModified(tabId);
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
  });

  it("keeps it and resumes the pending save when the user cancels", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });
    const saves: string[] = [];
    setModified(tabId, () => {
      saves.push("suspended");
      return () => saves.push("resumed");
    });
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(saves).toEqual(["suspended", "resumed"]);
  });
});

describe("closing a New Agent tab", () => {
  const draftId = "new-agent-draft";
  const draftKey = buildDraftStoreKey({ serverId: SERVER_ID, agentId: "", draftId });

  it("closes an empty draft without a prompt", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
  });

  it("keeps the conversation if it starts while the discard prompt is open", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().editDraftText({ draftKey, text: "My first prompt" });
    const answer = Promise.withResolvers<boolean>();
    dialog.answer(answer.promise);

    const close = closeTab(WORKSPACE_KEY, tabId);
    expect(dialog.prompts).toHaveLength(1);
    useWorkspaceLayoutStore.getState().replaceTab(WORKSPACE_KEY, tabId, {
      kind: "agent",
      agentId: "started-agent",
    });
    answer.resolve(true);

    await expect(close).resolves.toBe(false);
    expect(openTabIds()).toContain(tabId);
  });

  it("keeps the tab and unsent text when the user cancels", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().stageDraftText({ draftKey, text: "Keep my prompt" });
    expect(useDraftStore.getState().getDraftInput(draftKey)).toBeUndefined();
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(dialog.prompts).toHaveLength(1);
    expect(openTabIds()).toContain(tabId);
    expect(useDraftStore.getState().getDraftInput(draftKey)?.text).toBe("Keep my prompt");
  });

  it("abandons an attachment-only draft when the user confirms", async () => {
    const { closeTab, dialog } = setup();
    const tabId = open({ kind: "draft", draftId });
    useDraftStore.getState().saveDraftInput({
      draftKey,
      draft: {
        text: "",
        attachments: [
          { kind: "workspace_file", path: "README.md", selection: { kind: "whole_file" } },
        ],
      },
    });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
    expect(useDraftStore.getState().drafts[draftKey]).toMatchObject({
      lifecycle: "abandoned",
      input: { text: "", attachments: [] },
    });
  });
});

describe("closing a terminal tab", () => {
  function openTerminal(queryClient: QueryClient): string {
    queryClient.setQueryData(TERMINALS_KEY, {
      terminals: [{ id: "t1" }, { id: "t2" }],
    });
    return open({ kind: "terminal", terminalId: "t1" });
  }

  it("kills the terminal and drops it from the cached list once confirmed", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(daemon.requests).toEqual([["killTerminal", "t1"]]);
    expect(queryClient.getQueryData(TERMINALS_KEY)).toEqual({ terminals: [{ id: "t2" }] });
  });

  it("keeps the tab and the terminal when cancelled", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(daemon.requests).toEqual([]);
  });

  it("refetches the terminal list when the daemon cannot kill the terminal", async () => {
    const { closeTab, dialog, daemon, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    daemon.killSucceeds = false;
    dialog.answer(true);

    await closeTab(WORKSPACE_KEY, tabId);

    await vi.waitFor(() =>
      expect(queryClient.getQueryState(TERMINALS_KEY)?.isInvalidated).toBe(true),
    );
  });

  it("reports the tab as closing while its prompt is open and asks only once", async () => {
    const { closeTab, closing, dialog, queryClient } = setup();
    const tabId = openTerminal(queryClient);
    let answer: (confirmed: boolean) => void = () => {};
    dialog.answer(new Promise<boolean>((resolve) => (answer = resolve)));

    const first = closeTab(WORKSPACE_KEY, tabId);
    await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(true);
    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    answer(false);
    await first;
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(false);
    expect(dialog.prompts).toHaveLength(1);
  });
});

describe("closing one tab concurrently", () => {
  it("closes a simple tab once when two closes race and still reopens it", async () => {
    const { closeTab, closedTabs, reopenClosedTab } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });

    const first = closeTab(WORKSPACE_KEY, tabId);
    const second = closeTab(WORKSPACE_KEY, tabId);

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(openTabIds()).not.toContain(tabId);
    expect(closedTabs.getState()[WORKSPACE_KEY]).toHaveLength(1);

    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(openTabIds()).toContain(tabId);
  });

  it("runs browser cleanup once when two closes race", async () => {
    const { closeTab } = setup();
    const browserId = "browser-race";
    const tabId = open({ kind: "browser", browserId });
    const browserState = useBrowserStore.getState();
    const removeBrowser = vi.spyOn(browserState, "removeBrowser");

    try {
      const first = closeTab(WORKSPACE_KEY, tabId);
      const second = closeTab(WORKSPACE_KEY, tabId);

      await expect(Promise.all([first, second])).resolves.toEqual([true, false]);
      expect(removeBrowser).toHaveBeenCalledTimes(1);
      expect(removeBrowser).toHaveBeenCalledWith(browserId);
      expect(openTabIds()).not.toContain(tabId);
    } finally {
      removeBrowser.mockRestore();
    }
  });

  it("guards a modified tab before the discard prompt so only one prompt opens", async () => {
    const { closeTab, closing, dialog } = setup();
    const tabId = open({ kind: "file", path: "src/a.ts" });
    setModified(tabId);
    const answer = Promise.withResolvers<boolean>();
    dialog.answer(answer.promise);

    const first = closeTab(WORKSPACE_KEY, tabId);
    await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);
    expect(dialog.prompts).toHaveLength(1);

    answer.resolve(true);
    await expect(first).resolves.toBe(true);
    expect(openTabIds()).not.toContain(tabId);
    expect(closing.getState()[WORKSPACE_KEY]?.has(tabId)).toBe(false);
  });

  it("dismisses a sheet once when two closes race", async () => {
    const { closeTab } = setup();
    open({ kind: "file", path: "src/stays.ts" });
    useWorkspaceLayoutStore.getState().setLayoutMode("compact");
    seedAgent("parent");
    seedAgent("a-sheet", { parentAgentId: "parent" });
    const tabId = open({ kind: "agent", agentId: "a-sheet" });
    const sheetTabIds = () =>
      useWorkspaceLayoutStore
        .getState()
        .sheetsByWorkspace[WORKSPACE_KEY]?.map((sheet) => sheet.tab.tabId) ?? [];
    expect(sheetTabIds()).toEqual([tabId]);

    const first = closeTab(WORKSPACE_KEY, tabId);
    const second = closeTab(WORKSPACE_KEY, tabId);

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(sheetTabIds()).toEqual([]);
  });

  it("archives an agent once when two closes race", async () => {
    const { closeTab, daemon, toasts } = setup();
    seedAgent("a-race");
    const tabId = open({ kind: "agent", agentId: "a-race" });

    const first = closeTab(WORKSPACE_KEY, tabId);
    const second = closeTab(WORKSPACE_KEY, tabId);

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a-race"]]));
    expect(toasts).toHaveLength(1);
  });
});

describe("closing an agent tab", () => {
  it("archives an idle agent without asking", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1");
    const tabId = open({ kind: "agent", agentId: "a1" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a1"]]));
  });

  it("asks before archiving a running agent", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1", { status: "running" });
    const tabId = open({ kind: "agent", agentId: "a1" });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "a1"]]));
  });

  it("keeps a running agent and its tab when cancelled", async () => {
    const { closeTab, dialog, daemon } = setup();
    seedAgent("a1", { status: "running" });
    const tabId = open({ kind: "agent", agentId: "a1" });
    dialog.answer(false);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(false);

    expect(openTabIds()).toContain(tabId);
    expect(daemon.requests).toEqual([]);
  });

  it("closes a same-workspace subagent tab immediately and offline without archiving or blocking on updateAgent", async () => {
    const { closeTab, dialog, daemon, disconnect, errors, toasts } = setup();
    seedAgent("parent", { workspaceId: WORKSPACE_ID });
    seedAgent("child", { status: "running", parentAgentId: "parent", workspaceId: WORKSPACE_ID });
    const tabId = open({ kind: "agent", agentId: "child" });
    disconnect();

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    expect(daemon.requests).toEqual([]);
    expect(errors).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it("archives a cross-workspace subagent tab on close with running confirmation and Undo toast", async () => {
    const { closeTab, dialog, daemon, toasts } = setup();
    seedAgent("parent", { workspaceId: "workspace-parent" });
    seedAgent("cross-child", {
      status: "running",
      parentAgentId: "parent",
      workspaceId: WORKSPACE_ID,
    });
    const tabId = open({ kind: "agent", agentId: "cross-child" });
    dialog.answer(true);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toHaveLength(1);
    expect(toasts).toHaveLength(1);
    await vi.waitFor(() => expect(daemon.requests).toEqual([["archiveAgent", "cross-child"]]));
  });

  it("closes a read-only archived agent preview tab as layout-only without archive RPC or Undo toast", async () => {
    const { closeTab, dialog, daemon, toasts } = setup();
    seedAgent("archived-preview", {
      status: "idle",
      archivedAt: new Date("2026-10-01T00:00:00.000Z"),
    });
    const tabId = open({ kind: "agent", agentId: "archived-preview" });

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(openTabIds()).not.toContain(tabId);
    expect(dialog.prompts).toEqual([]);
    expect(toasts).toEqual([]);
    expect(daemon.requests).toEqual([]);
  });

  it("dismisses an agent's sheet without archiving it", async () => {
    const { closeTab, daemon } = setup();
    seedAgent("parent");
    seedAgent("child", { parentAgentId: "parent" });
    open({ kind: "file", path: "src/a.ts" });
    useWorkspaceLayoutStore.getState().setLayoutMode("compact");
    const tabId = open({ kind: "agent", agentId: "child" });
    const sheetTabIds = () =>
      useWorkspaceLayoutStore
        .getState()
        .sheetsByWorkspace[WORKSPACE_KEY]?.map((sheet) => sheet.tab.tabId) ?? [];
    expect(sheetTabIds()).toEqual([tabId]);

    await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);

    expect(sheetTabIds()).toEqual([]);
    expect(daemon.requests).toEqual([]);
  });
});

describe("closing a pane", () => {
  function openSidePane(): { paneId: string; tabIds: string[] } {
    open({ kind: "file", path: "src/stays.ts" });
    const paneId = useWorkspaceLayoutStore
      .getState()
      .splitPaneEmpty(WORKSPACE_KEY, { targetPaneId: "main", position: "right" });
    if (!paneId) throw new Error("Pane did not split");
    seedAgent("a1");
    return {
      paneId,
      tabIds: [
        open({ kind: "agent", agentId: "a1" }),
        open({ kind: "terminal", terminalId: "t1" }),
      ],
    };
  }

  function paneIds(): string[] {
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
    return collectAllPanes(layout.root).map((pane) => pane.id);
  }

  it("asks once, tears down every tab and removes the pane", async () => {
    const { closePane, dialog, daemon } = setup();
    const { paneId, tabIds } = openSidePane();
    dialog.answer(true);

    await expect(closePane(WORKSPACE_KEY, paneId)).resolves.toBe(true);

    expect(dialog.prompts).toHaveLength(1);
    expect(daemon.requests).toEqual([
      ["closeItems", { agentIds: ["a1"], terminalIds: [] }],
      ["closeItems", { agentIds: [], terminalIds: ["t1"] }],
    ]);
    expect(paneIds()).not.toContain(paneId);
    for (const tabId of tabIds) expect(openTabIds()).not.toContain(tabId);
  });

  it("keeps the pane and its tabs when cancelled", async () => {
    const { closePane, dialog, daemon } = setup();
    const { paneId, tabIds } = openSidePane();
    dialog.answer(false);

    await expect(closePane(WORKSPACE_KEY, paneId)).resolves.toBe(false);

    expect(daemon.requests).toEqual([]);
    expect(paneIds()).toContain(paneId);
    expect(openTabIds()).toEqual(expect.arrayContaining(tabIds));
  });

  it("still closes terminalIds when another client archived all batch agents while confirming", async () => {
    const { closeTabs, dialog, daemon, replica } = setup();
    seedAgent("a-race-1", {}, replica);
    const stayTab = open({ kind: "file", path: "src/stays.ts" });
    const agentTab = open({ kind: "agent", agentId: "a-race-1" });
    const terminalTab = open({ kind: "terminal", terminalId: "t-race-1" });

    let resolveDialog!: (confirmed: boolean) => void;
    dialog.answer(
      new Promise<boolean>((resolve) => {
        resolveDialog = resolve;
      }),
    );

    const closePromise = closeTabs(WORKSPACE_KEY, [agentTab, terminalTab], "others");
    await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));

    // Another client archives a-race-1 before the user confirms the dialog.
    replica.commitObservedArchived("a-race-1", "2026-11-01T00:00:00.000Z");
    resolveDialog(true);
    await expect(closePromise).resolves.toBe(true);

    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual([
        "closeItems",
        { agentIds: [], terminalIds: ["t-race-1"] },
      ]);
    });
    expect(mainTabIds()).toEqual([stayTab]);
  });

  it("reads the current client after confirmation when connections switch during bulk close", async () => {
    const { closeTabs, dialog, daemon, replica, switchDaemon } = setup();
    seedAgent("a-switch-1", {}, replica);
    const stayTab = open({ kind: "file", path: "src/stays.ts" });
    const agentTab = open({ kind: "agent", agentId: "a-switch-1" });
    const terminalTab = open({ kind: "terminal", terminalId: "t-switch-1" });

    let resolveDialog!: (confirmed: boolean) => void;
    dialog.answer(
      new Promise<boolean>((resolve) => {
        resolveDialog = resolve;
      }),
    );

    const closePromise = closeTabs(WORKSPACE_KEY, [agentTab, terminalTab], "others");
    await vi.waitFor(() => expect(dialog.prompts).toHaveLength(1));

    const switchedDaemon = switchDaemon();
    resolveDialog(true);
    await expect(closePromise).resolves.toBe(true);

    await vi.waitFor(() => {
      expect(switchedDaemon.requests).toEqual([
        ["closeItems", { agentIds: ["a-switch-1"], terminalIds: [] }],
        ["closeItems", { agentIds: [], terminalIds: ["t-switch-1"] }],
      ]);
    });
    expect(daemon.requests).toEqual([]);
    expect(mainTabIds()).toEqual([stayTab]);
  });
});

function mainTabIds(): string[] {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
  return [...(collectAllPanes(layout.root)[0]?.tabIds ?? [])];
}

describe("closed-tab recovery and archive undo toast", () => {
  it("records closed agent and utility tabs, skips terminals/drafts/new_tab/browser, and isolates stacks per workspace", async () => {
    const OTHER_WORKSPACE_KEY = `${SERVER_ID}:workspace-2`;
    const { closeTab, closedTabs, reopenClosedTab, dialog, toasts } = setup();
    dialog.answer(true);
    seedAgent("a-rec");

    const fileTab = open({ kind: "file", path: "src/index.ts" });
    const diffTab = open({ kind: "working_diff" });
    const changesTab = open({ kind: "changes_tree" });
    const prTab = open({ kind: "pull_request" });
    const pluginTab = open({
      kind: "plugin",
      pluginId: "plug-a",
      panelId: "panel-a",
      context: "workspace",
    });
    const agentTab = open({ kind: "agent", agentId: "a-rec" });
    const terminalTab = open({ kind: "terminal", terminalId: "t-skip" });
    const draftTab = open({ kind: "draft", draftId: "d-skip" });
    const browserTab = open({ kind: "browser", browserId: "b-skip" });
    const newTab = useWorkspaceLayoutStore
      .getState()
      .openTab({ workspaceKey: WORKSPACE_KEY, target: { kind: "new_tab" }, intent: "new" })!;

    for (const id of [
      fileTab,
      diffTab,
      changesTab,
      prTab,
      pluginTab,
      agentTab,
      terminalTab,
      draftTab,
      browserTab,
      newTab,
    ]) {
      await expect(closeTab(WORKSPACE_KEY, id)).resolves.toBe(true);
    }

    expect(closedTabs.getState()[WORKSPACE_KEY]?.map((entry) => entry.target.kind)).toEqual([
      "agent",
      "plugin",
      "pull_request",
      "changes_tree",
      "working_diff",
      "file",
    ]);
    expect(closedTabs.getState()[OTHER_WORKSPACE_KEY]).toBeUndefined();
    expect(reopenClosedTab(OTHER_WORKSPACE_KEY)).toBe(false);

    // Wait for the agent archive to converge before exercising LIFO reopen order.
    await vi.waitFor(() => expect(toasts.filter((toast) => !toast.dismissed)).toHaveLength(1));

    // Reopen in LIFO order: agent first (unarchived), then plugin, PR, changes, working_diff, file.
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    expect(closedTabs.getState()[WORKSPACE_KEY]).toBeUndefined();
  });

  it("caps closed-tab stack at 10 entries per workspace", async () => {
    const { closeTab, closedTabs } = setup();
    const tabIds = Array.from({ length: 12 }, (_, index) =>
      open({ kind: "file", path: `src/file-${index}.ts` }),
    );
    for (const tabId of tabIds) {
      await expect(closeTab(WORKSPACE_KEY, tabId)).resolves.toBe(true);
    }
    const stack = closedTabs.getState()[WORKSPACE_KEY] ?? [];
    expect(stack).toHaveLength(10);
    expect(stack[0]?.target).toEqual({ kind: "file", path: "src/file-11.ts" });
    expect(stack[9]?.target).toEqual({ kind: "file", path: "src/file-2.ts" });
  });

  it("reopening a closed agent tab unarchives it live and focuses it at its original position", async () => {
    const { closeTab, reopenClosedTab, daemon } = setup();
    seedAgent("a-first");
    seedAgent("a-mid");
    seedAgent("a-last");
    const firstTab = open({ kind: "agent", agentId: "a-first" });
    const midTab = open({ kind: "agent", agentId: "a-mid" });
    const lastTab = open({ kind: "agent", agentId: "a-last" });

    await expect(closeTab(WORKSPACE_KEY, midTab)).resolves.toBe(true);
    expect(mainTabIds()).toEqual([firstTab, lastTab]);

    // Simulate the daemon marking a-mid archived after closing.
    seedAgent("a-mid", { archivedAt: new Date("2026-11-01T00:00:00.000Z") });
    daemon.requests.length = 0;

    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);

    await vi.waitFor(() => {
      expect(daemon.requests).toEqual([["refreshAgent", "a-mid"]]);
    });
    expect(mainTabIds()).toEqual([firstTab, midTab, lastTab]);
    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
    const pane = collectAllPanes(layout.root)[0];
    expect(pane?.focusedTabId).toBe(midTab);
  });

  it("removes the dead tab and opens the next closed entry if a closed agent was deleted on the host", async () => {
    const { closeTab, reopenClosedTab, daemon } = setup();
    const keepTab = open({ kind: "file", path: "src/keep.ts" });
    const fallbackTab = open({ kind: "file", path: "src/fallback.ts" });
    seedAgent("a-gone");
    const goneTab = open({ kind: "agent", agentId: "a-gone" });

    await expect(closeTab(WORKSPACE_KEY, fallbackTab)).resolves.toBe(true);
    await expect(closeTab(WORKSPACE_KEY, goneTab)).resolves.toBe(true);

    seedAgent("a-gone", { archivedAt: new Date("2026-11-01T00:00:00.000Z") });
    daemon.missingAgentIds.add("a-gone");

    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    await vi.waitFor(() => {
      expect(mainTabIds()).toEqual([keepTab, fallbackTab]);
    });
  });

  it("defers the Agent archived toast until the archive converges and Undo restores it", async () => {
    const { closeTab, daemon, toasts } = setup();
    seedAgent("a-undo-grace");
    const stayedTab = open({ kind: "file", path: "src/stay.ts" });
    const agentTab = open({ kind: "agent", agentId: "a-undo-grace" });

    let resolveArchive: (() => void) | undefined;
    daemon.archivePromiseFactory = () =>
      new Promise<void>((resolve) => {
        resolveArchive = resolve;
      });

    const closePromise = closeTab(WORKSPACE_KEY, agentTab);
    await vi.waitFor(() => expect(resolveArchive).toBeTypeOf("function"));
    // No Undo affordance while the archive is still in flight.
    expect(toasts).toHaveLength(0);

    resolveArchive!();
    await expect(closePromise).resolves.toBe(true);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]?.count).toBe(1);
    expect(mainTabIds()).toEqual([stayedTab]);

    toasts[0]!.onUndo();
    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["refreshAgent", "a-undo-grace"]);
    });
    expect(mainTabIds()).toEqual([stayedTab, agentTab]);
  });

  it("does not undo an archive while it is in flight and shows Undo after it converges", async () => {
    const { closeTab, reopenClosedTab, daemon, toasts } = setup();
    seedAgent("a-undo");
    const stayedTab = open({ kind: "file", path: "src/stay.ts" });
    const agentTab = open({ kind: "agent", agentId: "a-undo" });

    let resolveArchive: (() => void) | undefined;
    daemon.archivePromiseFactory = () =>
      new Promise<void>((resolve) => {
        resolveArchive = resolve;
      });

    const closePromise = closeTab(WORKSPACE_KEY, agentTab);
    await vi.waitFor(() => expect(resolveArchive).toBeTypeOf("function"));
    expect(toasts).toHaveLength(0);

    // Reopening while the archive is still in flight must not queue an unarchive
    // behind it; the archive has to win.
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(false);
    expect(daemon.requests.filter((request) => request[0] === "unarchiveAgent")).toEqual([]);

    resolveArchive!();
    await expect(closePromise).resolves.toBe(true);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]?.count).toBe(1);
    expect(mainTabIds()).toEqual([stayedTab]);

    toasts[0]!.onUndo();
    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["refreshAgent", "a-undo"]);
    });
    expect(mainTabIds()).toEqual([stayedTab, agentTab]);
  });

  it("shows ONE Agent archived toast on bulk tab close and restores the batch on Undo without spamming", async () => {
    const { closeTabs, daemon, dialog, toasts } = setup();
    seedAgent("b1");
    seedAgent("b2");
    const stayTab = open({ kind: "file", path: "src/stay.ts" });
    const agentTab1 = open({ kind: "agent", agentId: "b1" });
    const agentTab2 = open({ kind: "agent", agentId: "b2" });
    const fileTab = open({ kind: "file", path: "src/extra.ts" });
    dialog.answer(true);

    await expect(closeTabs(WORKSPACE_KEY, [agentTab1, agentTab2, fileTab], "others")).resolves.toBe(
      true,
    );

    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.count).toBe(2);
    expect(mainTabIds()).toEqual([stayTab]);

    seedAgent("b1", { archivedAt: new Date("2026-11-01T00:00:00.000Z") });
    seedAgent("b2", { archivedAt: new Date("2026-11-01T00:00:00.000Z") });
    daemon.requests.length = 0;

    toasts[0]!.onUndo();

    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["refreshAgent", "b1"]);
      expect(daemon.requests).toContainEqual(["refreshAgent", "b2"]);
    });
    expect(mainTabIds()).toEqual([stayTab, agentTab1, agentTab2, fileTab]);
  });

  it("restores all tabs from a >10 tab bulk Undo batch without dropping earlier agents or utility tabs", async () => {
    const { closeTabs, daemon, dialog, toasts, closedTabs } = setup();
    const stayTab = open({ kind: "file", path: "src/keep.ts" });
    seedAgent("batch-agent-0");
    const agentTab = open({ kind: "agent", agentId: "batch-agent-0" });
    const utilityTabs = Array.from({ length: 10 }, (_, index) =>
      open({ kind: "file", path: `src/u-${index}.ts` }),
    );
    dialog.answer(true);

    await expect(closeTabs(WORKSPACE_KEY, [agentTab, ...utilityTabs], "others")).resolves.toBe(
      true,
    );

    // Shortcut stack stays capped at 10, while bulk Undo keeps all 11 tabs.
    expect(closedTabs.getState()[WORKSPACE_KEY]).toHaveLength(10);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.count).toBe(1);
    expect(mainTabIds()).toEqual([stayTab]);

    toasts[0]!.onUndo();

    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["refreshAgent", "batch-agent-0"]);
    });
    expect(mainTabIds()).toEqual([stayTab, agentTab, ...utilityTabs]);
  });

  it("reopening a bulk-closed agent immediately after closeItems works without waiting for stream events", async () => {
    const { closeTabs, reopenClosedTab, daemon, dialog } = setup();
    seedAgent("bulk-fast-1");
    seedAgent("bulk-fast-2");
    const stayTab = open({ kind: "file", path: "src/stay.ts" });
    const t1 = open({ kind: "agent", agentId: "bulk-fast-1" });
    const t2 = open({ kind: "agent", agentId: "bulk-fast-2" });
    dialog.answer(true);

    await expect(closeTabs(WORKSPACE_KEY, [t1, t2], "others")).resolves.toBe(true);
    expect(mainTabIds()).toEqual([stayTab]);

    daemon.requests.length = 0;
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);

    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["refreshAgent", "bulk-fast-2"]);
    });
    expect(mainTabIds()).toEqual([stayTab, t2]);
  });

  it("uses unarchiveAgent when supported and blocks undo until the archive converges", async () => {
    const { closeTab, reopenClosedTab, daemon, toasts, replica } = setup();
    daemon.supportsUnarchiveAgent = true;
    seedAgent("a-race", {}, replica);
    const stayTab = open({ kind: "file", path: "src/stay.ts" });
    const agentTab = open({ kind: "agent", agentId: "a-race" });

    let resolveArchive!: () => void;
    let archiveCall = 0;
    daemon.archivePromiseFactory = () =>
      new Promise<void>((resolve) => {
        archiveCall += 1;
        if (archiveCall === 1) resolveArchive = resolve;
      });

    const closePromise = closeTab(WORKSPACE_KEY, agentTab);
    await vi.waitFor(() => expect(archiveCall).toBe(1));
    expect(toasts).toHaveLength(0);

    // The archive is still in flight, so reopening must be refused rather than
    // queue an unarchive behind it.
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(false);
    expect(
      daemon.requests.filter((request) => request[0] === "unarchiveAgent"),
    ).toEqual([]);

    resolveArchive();
    await expect(closePromise).resolves.toBe(true);
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(mainTabIds()).toEqual([stayTab]);

    toasts[0]!.onUndo();
    await vi.waitFor(() => {
      expect(daemon.requests).toContainEqual(["unarchiveAgent", "a-race"]);
    });
    expect(mainTabIds()).toEqual([stayTab, agentTab]);
  });

  it("holds overlay on bulk closeItems transport timeout without rolling back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { closeTabs, daemon, dialog, toasts, replica } = setup();
      seedAgent("bulk-timeout-1", {}, replica);
      seedAgent("bulk-timeout-2", {}, replica);
      open({ kind: "file", path: "src/stay.ts" });
      const t1 = open({ kind: "agent", agentId: "bulk-timeout-1" });
      const t2 = open({ kind: "agent", agentId: "bulk-timeout-2" });
      dialog.answer(true);

      let rejectCloseItems!: (error: Error) => void;
      daemon.archivePromiseFactory = () =>
        new Promise<void>((_resolve, reject) => {
          rejectCloseItems = reject;
        });

      await expect(closeTabs(WORKSPACE_KEY, [t1, t2], "others")).resolves.toBe(true);
      expect(toasts).toHaveLength(1);

      rejectCloseItems(new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT"));
      await Promise.resolve();
      await Promise.resolve();

      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-timeout-1")?.archivedAt,
      ).not.toBeNull();
      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-timeout-2")?.archivedAt,
      ).not.toBeNull();
      expect(toasts[0]?.dismissed).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("preserves saved tab state when closing and reopening utility tabs", async () => {
    const { closeTab, reopenClosedTab } = setup();
    open({ kind: "file", path: "src/stay.ts" });
    const diffTab = open({ kind: "working_diff" });
    const savedState = { treeVisible: true, treeWidth: 280, collapsed: ["packages/app"] };
    useWorkspaceLayoutStore.getState().setTabState(WORKSPACE_KEY, diffTab, savedState);

    await expect(closeTab(WORKSPACE_KEY, diffTab)).resolves.toBe(true);
    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);

    const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[WORKSPACE_KEY];
    const reopened = collectAllTabs(layout.root).find(
      (candidate) => candidate.target.kind === "working_diff",
    );
    expect(reopened?.state).toEqual(savedState);
  });

  it("rolls back optimistic agent archive and dismisses toast if bulk closeItems rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { closeTabs, daemon, dialog, toasts, closedTabs } = setup();
      seedAgent("bulk-fail-1");
      seedAgent("bulk-fail-2");
      open({ kind: "file", path: "src/stay.ts" });
      const t1 = open({ kind: "agent", agentId: "bulk-fail-1" });
      const t2 = open({ kind: "agent", agentId: "bulk-fail-2" });
      dialog.answer(true);

      let rejectCloseItems!: (error: Error) => void;
      daemon.archivePromiseFactory = () =>
        new Promise<void>((_resolve, reject) => {
          rejectCloseItems = reject;
        });

      await expect(closeTabs(WORKSPACE_KEY, [t1, t2], "others")).resolves.toBe(true);
      expect(toasts).toHaveLength(1);
      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-fail-1")?.archivedAt,
      ).not.toBeNull();
      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-fail-2")?.archivedAt,
      ).not.toBeNull();

      rejectCloseItems(new Error("connection lost"));

      await vi.waitFor(() => {
        expect(
          useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-fail-1")?.archivedAt,
        ).toBeNull();
        expect(
          useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-fail-2")?.archivedAt,
        ).toBeNull();
        expect(toasts[0]?.dismissed).toBe(true);
        expect(closedTabs.getState()[WORKSPACE_KEY]).toBeUndefined();
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("restores omitted agents when closeItems partially fails on the host", async () => {
    const { closeTabs, daemon, dialog, toasts, closedTabs } = setup();
    seedAgent("bulk-ok");
    seedAgent("bulk-partial-fail");
    open({ kind: "file", path: "src/stay.ts" });
    const tOk = open({ kind: "agent", agentId: "bulk-ok" });
    const tFail = open({ kind: "agent", agentId: "bulk-partial-fail" });
    daemon.failedBulkAgentIds.add("bulk-partial-fail");
    dialog.answer(true);

    let resolveCloseItems!: () => void;
    daemon.archivePromiseFactory = () =>
      new Promise<void>((resolve) => {
        resolveCloseItems = resolve;
      });

    await expect(closeTabs(WORKSPACE_KEY, [tOk, tFail], "others")).resolves.toBe(true);
    expect(toasts).toHaveLength(1);
    expect(
      useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-partial-fail")?.archivedAt,
    ).not.toBeNull();

    resolveCloseItems();

    await vi.waitFor(() => {
      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-partial-fail")?.archivedAt,
      ).toBeNull();
      expect(
        useSessionStore.getState().sessions[SERVER_ID]?.agents.get("bulk-ok")?.archivedAt,
      ).not.toBeNull();
    });
    const remainingIds = (closedTabs.getState()[WORKSPACE_KEY] ?? []).map((e) =>
      e.target.kind === "agent" ? e.target.agentId : e.target.kind,
    );
    expect(remainingIds).toEqual(["bulk-ok"]);
  });

  it("caps utility-only bulk closes to the 10-entry stack without tagging Undo batches", async () => {
    const { closeTabs, dialog, toasts, closedTabs } = setup();
    open({ kind: "file", path: "src/stay.ts" });
    const utilityTabs = Array.from({ length: 12 }, (_, index) =>
      open({ kind: "file", path: `src/util-${index}.ts` }),
    );
    dialog.answer(true);

    await expect(closeTabs(WORKSPACE_KEY, utilityTabs, "others")).resolves.toBe(true);
    expect(toasts).toHaveLength(0);
    const stack = closedTabs.getState()[WORKSPACE_KEY] ?? [];
    expect(stack).toHaveLength(10);
    expect(stack.every((entry) => entry.batchId === undefined)).toBe(true);
  });

  it("keeps the reopened agent tab and reports the error when resume fails with a generic 'not found' provider error", async () => {
    const { closeTab, reopenClosedTab, daemon, errors } = setup();
    const keepTab = open({ kind: "file", path: "src/keep.ts" });
    const olderTab = open({ kind: "file", path: "src/older.ts" });
    seedAgent("a-cli-missing");
    const agentTab = open({ kind: "agent", agentId: "a-cli-missing" });

    await expect(closeTab(WORKSPACE_KEY, olderTab)).resolves.toBe(true);
    await expect(closeTab(WORKSPACE_KEY, agentTab)).resolves.toBe(true);

    seedAgent("a-cli-missing", { archivedAt: new Date("2026-11-01T00:00:00.000Z") });
    daemon.refreshErrors.set("a-cli-missing", "command not found on PATH");

    expect(reopenClosedTab(WORKSPACE_KEY)).toBe(true);
    await vi.waitFor(() => {
      expect(errors).toEqual(["command not found on PATH"]);
    });
    expect(mainTabIds()).toEqual([keepTab, agentTab]);
  });

  it("cancels pending terminals in bulk close without calling closeItems for them", async () => {
    const cancelled: string[] = [];
    const { closeTabs, daemon, dialog } = setup({
      pendingTerminals: {
        has: (wk, id) => wk === WORKSPACE_KEY && id === "trm_pending12345678",
        cancel: (_wk, id) => cancelled.push(id),
      },
    });
    const keepTab = open({ kind: "file", path: "src/keep.ts" });
    const pendingTab = open({ kind: "terminal", terminalId: "trm_pending12345678" });
    const liveTab = open({ kind: "terminal", terminalId: "trm_live87654321" });
    dialog.answer(true);

    await expect(closeTabs(WORKSPACE_KEY, [pendingTab, liveTab], "others")).resolves.toBe(true);

    expect(cancelled).toEqual(["trm_pending12345678"]);
    expect(daemon.requests).toEqual([
      ["closeItems", { agentIds: [], terminalIds: ["trm_live87654321"] }],
    ]);
    expect(mainTabIds()).toEqual([keepTab]);
  });

  it("closes a single pending terminal tab immediately without confirmation and cancels it", async () => {
    const cancelled: string[] = [];
    const { closeTab, daemon, dialog } = setup({
      pendingTerminals: {
        has: (wk, id) => wk === WORKSPACE_KEY && id === "trm_pending12345678",
        cancel: (_wk, id) => cancelled.push(id),
      },
    });
    const keepTab = open({ kind: "file", path: "src/keep.ts" });
    const pendingTab = open({ kind: "terminal", terminalId: "trm_pending12345678" });

    await expect(closeTab(WORKSPACE_KEY, pendingTab)).resolves.toBe(true);

    expect(dialog.prompts).toEqual([]);
    expect(cancelled).toEqual(["trm_pending12345678"]);
    expect(daemon.requests).toEqual([]);
    expect(mainTabIds()).toEqual([keepTab]);
  });

  it("kills a terminal in bulk close if it finishes starting before confirmation resolves", async () => {
    const pendingIds = new Set(["trm_attachduring00"]);
    const cancelled: string[] = [];
    const { closeTabs, daemon, dialog } = setup({
      pendingTerminals: {
        has: (wk, id) => wk === WORKSPACE_KEY && pendingIds.has(id),
        cancel: (_wk, id) => cancelled.push(id),
      },
    });
    const keepTab = open({ kind: "file", path: "src/keep.ts" });
    const startingTab = open({ kind: "terminal", terminalId: "trm_attachduring00" });

    let resolveConfirm!: (value: boolean) => void;
    dialog.answer(
      new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    );

    const closing = closeTabs(WORKSPACE_KEY, [startingTab], "others");
    expect(dialog.prompts).toHaveLength(1);

    // Terminal finishes starting and becomes live before the user confirms.
    pendingIds.delete("trm_attachduring00");
    resolveConfirm(true);
    await expect(closing).resolves.toBe(true);

    expect(cancelled).toEqual([]);
    expect(daemon.requests).toEqual([
      ["closeItems", { agentIds: [], terminalIds: ["trm_attachduring00"] }],
    ]);
    expect(mainTabIds()).toEqual([keepTab]);
  });
});
