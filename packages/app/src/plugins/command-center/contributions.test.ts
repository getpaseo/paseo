import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  defineRpc,
  type PluginAgentSnapshot,
  type PluginWorkspaceSnapshot,
} from "@getpaseo/plugin";
import { type PluginCommandCenterItemContribution } from "@getpaseo/plugin/client";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { InstalledPlugin } from "../types";
import { buildPluginCommandCenterContributions } from "./contributions";

import { entityRefs } from "../client-state/refs";
const workspace: PluginWorkspaceSnapshot = {
  ref: entityRefs.workspace("host-1", "workspace-1"),
  hostId: "host-1",
  project: entityRefs.project("host-1", "project-1"),
  pinnedAt: null,
  labels: [],
  background: false,
  branch: null,
  createdAt: null,
  lastPromptAt: null,
  parentAgent: null,
  parentWorkspace: null,
  indicator: "running",
  indicatorLabel: "Running",
  id: "workspace-1",
  projectId: "project-1",
  projectDisplayName: "Paseo",
  projectRootPath: "/repo/paseo",
  directory: "/repo/paseo/review",
  projectKind: "git",
  kind: "worktree",
  name: "Review",
  title: null,
  status: "running",
  statusEnteredAt: null,
  archivingAt: null,
  diffStat: null,
  metadata: {},
};

const agent: PluginAgentSnapshot = {
  ref: entityRefs.agent("host-1", "agent-1"),
  hostId: "host-1",
  workspace: workspace.ref,
  parentAgent: null,
  id: "agent-1",
  workspaceId: workspace.id,
  provider: "codex",
  status: "running",
  backgroundWork: { count: 0 },
  background: false,
  createdAt: "2026-08-16T10:00:00.000Z",
  updatedAt: "2026-08-16T10:00:00.000Z",
  lastActivityAt: "2026-08-16T10:00:00.000Z",
  title: "Review",
  cwd: workspace.directory,
  model: "gpt-5.6",
  currentModeId: null,
  thinkingOptionId: null,
  requiresAttention: false,
  attentionReason: null,
  parentAgentId: null,
  labels: {},
  metadata: {},
};

const inspect = defineRpc({
  name: "review.inspect",
  input: z.object({ value: z.number() }),
  output: z.object({ value: z.number() }),
});

type AgentCommandItem = Extract<PluginCommandCenterItemContribution, { context: "agent" }>;

function plugin(onAgentSelect: AgentCommandItem["onSelect"]): InstalledPlugin {
  return {
    id: "review",
    serverId: "host-1",
    clientBundle: "bundle",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "plugin-command-test",
        clientType: "cli",
      }),
    ),
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    invoke: async (method: string, input: unknown) => {
      expect(method).toBe("review.inspect");
      return { value: inspect.input.parse(input).value + 1 };
    },
    queryClient: new QueryClient(),
    cleanup: () => {},
    settingsScreens: [],
    surfaces: [{ id: "main", title: "Main", Component: () => null }],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [
      {
        id: "details",
        title: "Details",
        icon: "Scan",
        context: "agent",
        locations: ["workspace", "explorer"],
        Component: () => null,
      },
    ],
    actions: [{ id: "open", title: "Open review", icon: "Scan", context: "workspace" }],
    keybindings: [],
    commandCenterItems: [
      { id: "open-review", action: "open", keywords: ["inspect"] },
      {
        id: "global",
        title: "Global review",
        icon: "Scan",
        context: "global",
        onSelect: () => {},
      },
      {
        id: "workspace",
        title: "Workspace review",
        icon: "Scan",
        context: "workspace",
        onSelect: () => {},
      },
      {
        id: "agent",
        title: "Agent review",
        icon: "Scan",
        context: "agent",
        onSelect: onAgentSelect,
      },
    ],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
    chatFooterItems: [],
  };
}

function stateSource() {
  return {
    subscribe() {
      return () => {};
    },
    getSnapshot() {
      return { workspaces: [workspace], agents: [agent], projects: [], terminals: [] };
    },
    getProject() {
      return null;
    },
    getTerminal() {
      return null;
    },
    getWorkspace(id: string) {
      return id === workspace.id ? workspace : null;
    },
    getAgent(id: string) {
      return id === agent.id ? agent : null;
    },
  };
}

describe("plugin Command Center contributions", () => {
  it("shows only contributions whose synchronous context exists", () => {
    const installed = plugin(() => undefined);
    const common = {
      plugins: [installed],
      state: stateSource(),
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: () => null,
      pluginName: (pluginId: string) => pluginId,
      canDispatch: () => true,
      dispatch() {},
    };

    expect(
      buildPluginCommandCenterContributions({
        ...common,
        workspaceId: null,
        agentId: null,
      }).map((item) => item.id),
    ).toEqual(["review:global"]);
    expect(
      buildPluginCommandCenterContributions({
        ...common,
        workspaceId: workspace.id,
        agentId: null,
      }).map((item) => item.id),
    ).toEqual(["review:open-review", "review:global", "review:workspace"]);
    expect(
      buildPluginCommandCenterContributions({
        ...common,
        workspaceId: workspace.id,
        agentId: agent.id,
      }).map((item) => item.id),
    ).toEqual(["review:open-review", "review:global", "review:workspace", "review:agent"]);
  });

  it("supplies the direct API, typed RPC, snapshots, and narrow navigation", async () => {
    const opened: string[] = [];
    let rpcValue = 0;
    let receivedPaseo: PaseoApi | null = null;
    const installed = plugin(async (context) => {
      expect(context.workspace).toBe(workspace);
      expect(context.agent).toBe(agent);
      receivedPaseo = context.paseo;
      rpcValue = (await context.rpc(inspect, { value: 4 })).value;
      context.openSurface("main");
      context.openPanel("details", { location: "explorer" });
    });
    const actions = buildPluginCommandCenterContributions({
      plugins: [installed],
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: agent.id,
      navigation: {
        openSettings() {},
        openSurface(pluginId, surfaceId) {
          opened.push(`${pluginId}/surface/${surfaceId}`);
        },
        openWorkspacePanel(pluginId, panelId, location) {
          opened.push(`${pluginId}/workspace/${panelId}/${location}`);
        },
        openAgentPanel(pluginId, panelId, agentId, location) {
          opened.push(`${pluginId}/agent/${panelId}/${agentId}/${location}`);
        },
      },
      reportError(error) {
        throw error;
      },
      shortcutKeys: () => null,
      pluginName: (pluginId: string) => pluginId,
      canDispatch: () => true,
      dispatch() {},
    });

    await actions.find((action) => action.id === "review:agent")?.run?.();

    expect(rpcValue).toBe(5);
    // Commands use the plugin's one client.
    expect(receivedPaseo).toBe(installed.paseo);
    expect(opened).toEqual(["review/surface/main", "review/agent/details/agent-1/explorer"]);
  });

  it("runs an action row through the action, with the action's title and keys", () => {
    const dispatched: string[] = [];
    const rows = buildPluginCommandCenterContributions({
      canDispatch: () => true,
      plugins: [plugin(() => undefined)],
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: null,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      pluginName: (pluginId: string) => pluginId,
      shortcutKeys: (actionId) =>
        actionId === "plugin-review/open" ? [["mod", "shift", "r"]] : null,
      dispatch(actionId) {
        dispatched.push(actionId);
      },
    });
    const row = rows.find((candidate) => candidate.id === "review:open-review");

    expect(row?.presentation).toMatchObject({
      kind: "action",
      title: "Open review",
      shortcutKeys: [["mod", "shift", "r"]],
    });
    expect(row?.keywords).toEqual(["inspect"]);
    void row?.run?.();
    expect(dispatched).toEqual(["plugin-review/open"]);
  });

  it("titles a plugin's group with its display name, not its install id", () => {
    const rows = buildPluginCommandCenterContributions({
      canDispatch: () => true,
      plugins: [plugin(() => undefined)],
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: agent.id,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      pluginName: (pluginId) => (pluginId === "review" ? "Code review" : pluginId),
      shortcutKeys: () => null,
      dispatch() {},
    });

    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((row) => row.presentation)).toEqual(
      rows.map(() => expect.objectContaining({ sectionTitle: "Code review" })),
    );
  });

  it("leaves out an action row while nothing can run its action", () => {
    const rows = buildPluginCommandCenterContributions({
      plugins: [plugin(() => undefined)],
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: null,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: () => null,
      pluginName: (pluginId: string) => pluginId,
      canDispatch: (actionId) => actionId !== "plugin-review/open",
      dispatch() {},
    });

    expect(rows.map((row) => row.id)).not.toContain("review:open-review");
  });

  it("removes every contribution when its installation disappears", () => {
    expect(
      buildPluginCommandCenterContributions({
        plugins: [],
        state: stateSource(),
        workspaceId: workspace.id,
        agentId: agent.id,
        navigation: {
          openSettings() {},
          openSurface() {},
          openWorkspacePanel() {},
          openAgentPanel() {},
        },
        reportError() {},
        shortcutKeys: () => null,
        pluginName: (pluginId: string) => pluginId,
        canDispatch: () => true,
        dispatch() {},
      }),
    ).toEqual([]);
  });

  it("preserves first-match semantics when a plugin registers duplicate action IDs", () => {
    const installed = plugin(() => undefined);
    installed.actions = [
      { id: "dup", title: "First duplicate", icon: "Scan", context: "global" },
      { id: "dup", title: "Second duplicate", icon: "Folder", context: "agent" },
    ];
    installed.commandCenterItems = [{ id: "dup-item", action: "dup", keywords: ["first"] }];

    const rows = buildPluginCommandCenterContributions({
      plugins: [installed],
      state: stateSource(),
      workspaceId: null,
      agentId: null,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: () => [["mod", "d"]],
      pluginName: () => "Review",
      canDispatch: () => true,
      dispatch() {},
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "review:dup-item",
      group: "plugin:review",
      groupRank: 5,
      rank: 0,
      keywords: ["first"],
      visibility: "always",
      presentation: {
        kind: "action",
        title: "First duplicate",
        sectionTitle: "Review",
        shortcutKeys: [["mod", "d"]],
      },
    });
    expect(rows[0]?.presentation.icon).toBeDefined();
  });

  it("skips items referencing missing actions without shifting subsequent item ranks", () => {
    const installed = plugin(() => undefined);
    installed.actions = [{ id: "present", title: "Present action", context: "global" }];
    installed.commandCenterItems = [
      { id: "missing-0", action: "does-not-exist" },
      { id: "present-1", action: "present" },
      { id: "missing-2", action: "also-missing" },
      {
        id: "legacy-3",
        title: "Legacy global",
        icon: "Scan",
        context: "global",
        onSelect: () => {},
      },
    ];

    const rows = buildPluginCommandCenterContributions({
      plugins: [installed],
      state: stateSource(),
      workspaceId: null,
      agentId: null,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: () => null,
      pluginName: () => "Review",
      canDispatch: () => true,
      dispatch() {},
    });

    expect(rows.map((row) => ({ id: row.id, rank: row.rank }))).toEqual([
      { id: "review:present-1", rank: 1 },
      { id: "review:legacy-3", rank: 3 },
    ]);
    // Action without icon omits the `icon` property.
    expect("icon" in rows[0]!.presentation).toBe(false);
    expect("shortcutKeys" in rows[0]!.presentation).toBe(false);
  });

  it("hoists pluginName once per plugin with emitted items and skips plugins with no emitted items", () => {
    const pluginWithItems = plugin(() => undefined);
    pluginWithItems.id = "active";

    const pluginWithEmptyItems = plugin(() => undefined);
    pluginWithEmptyItems.id = "empty";
    pluginWithEmptyItems.commandCenterItems = [];

    const pluginAllFiltered = plugin(() => undefined);
    pluginAllFiltered.id = "filtered";
    pluginAllFiltered.commandCenterItems = [{ id: "only-missing", action: "nope" }];

    const pluginNameCalls: string[] = [];
    const rows = buildPluginCommandCenterContributions({
      plugins: [pluginWithItems, pluginWithEmptyItems, pluginAllFiltered],
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: agent.id,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: () => null,
      pluginName: (pluginId) => {
        pluginNameCalls.push(pluginId);
        return `Display:${pluginId}`;
      },
      canDispatch: () => true,
      dispatch() {},
    });

    expect(rows).toHaveLength(4);
    expect(pluginNameCalls).toEqual(["active"]);
    expect(
      rows.every(
        (row) =>
          row.presentation.kind === "action" && row.presentation.sectionTitle === "Display:active",
      ),
    ).toBe(true);
  });

  it("produces exact equivalence with baseline across a large multi-plugin catalog", () => {
    const contexts = ["global", "workspace", "agent"] as const;
    const actionTargetFor = (i: number): string => {
      if (i % 17 === 0) return `missing-${i}`;
      if (i % 25 === 0) return `dup-${Math.floor(i / 25)}`;
      return `action-${i}`;
    };
    const plugins: InstalledPlugin[] = [];
    for (let p = 0; p < 10; p++) {
      const installed = plugin(() => undefined);
      installed.id = `plugin-${p}`;
      installed.actions = Array.from({ length: 120 }, (_, i) => ({
        id: i % 25 === 0 ? `dup-${Math.floor(i / 25)}` : `action-${i}`,
        title: `Plugin ${p} Action ${i}`,
        ...(i % 3 !== 0 ? { icon: "Scan" as const } : {}),
        context: contexts[i % 3]!,
      }));
      installed.commandCenterItems = Array.from({ length: 120 }, (_, i) => {
        if (i % 10 === 0) {
          return {
            id: `legacy-${i}`,
            title: `Legacy ${p}-${i}`,
            icon: "Scan" as const,
            context: contexts[(i / 10) % 3]!,
            keywords: [`kw-${i}`],
            onSelect: () => {},
          };
        }
        return {
          id: `item-${i}`,
          action: actionTargetFor(i),
          ...(i % 2 === 0 ? { keywords: [`k-${p}-${i}`] } : {}),
        };
      });
      plugins.push(installed);
    }

    const source = {
      plugins,
      state: stateSource(),
      workspaceId: workspace.id,
      agentId: agent.id,
      navigation: {
        openSettings() {},
        openSurface() {},
        openWorkspacePanel() {},
        openAgentPanel() {},
      },
      reportError() {},
      shortcutKeys: (actionId: string) =>
        actionId.endsWith("2") ? ([["mod", "k"]] as [["mod", "k"]]) : null,
      pluginName: (pluginId: string) => `Name(${pluginId})`,
      canDispatch: (actionId: string) => !actionId.endsWith("7"),
      dispatch() {},
    };

    const normalize = (rows: ReturnType<typeof buildPluginCommandCenterContributions>) =>
      rows.map(({ run: _run, ...rest }) => rest);

    // Run twice to exercise both cold and warm WeakMap cache paths.
    const first = buildPluginCommandCenterContributions(source);
    const second = buildPluginCommandCenterContributions(source);
    expect(normalize(second)).toEqual(normalize(first));

    // Spot-check expected properties against a direct linear scan of actions.
    const expectedIds: string[] = [];
    for (const p of plugins) {
      for (const item of p.commandCenterItems) {
        if ("action" in item) {
          const action = p.actions.find((candidate) => candidate.id === item.action);
          if (!action) continue;
          const actionId = `plugin-${p.id}/${action.id}`;
          if (!source.canDispatch(actionId)) continue;
          expectedIds.push(`${p.id}:${item.id}`);
        } else {
          expectedIds.push(`${p.id}:${item.id}`);
        }
      }
    }
    expect(first.map((row) => row.id)).toEqual(expectedIds);
    expect(first.length).toBeGreaterThan(900);
  });
});
