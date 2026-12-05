import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sourceFilePanel } from "@/file-panels/catalog";
import { FilePanelChoiceModel } from "@/file-panels/choice/model";
import { registerFilePanelChoice } from "@/file-panels/choice/registry";
import type { FilePanel } from "@/file-panels/panels";
import { resolveFilePanel } from "@/file-panels/resolve";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import type { SplitPane } from "@/stores/workspace-layout-store";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useExplorerActivePanelMinWidth } from "./active-panel-min-width";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SERVER_ID = "min-width-server";
const WORKSPACE_ID = "min-width-workspace";
const AGENT_ID = "min-width-agent";
const PLUGIN_ID = "min-width-plugin";

const CLIENT_BUNDLE = `(function() {
  return {
    default: function(client) {
      client.addWorkspacePanel({
        id: "wide-workspace",
        title: "Wide Workspace",
        icon: "PanelsTopLeft",
        locations: ["explorer"],
        minWidth: 480,
        Component: function() { return null; },
      });
      client.addAgentPanel({
        id: "wide-agent",
        title: "Wide Agent",
        icon: "Scan",
        locations: ["explorer"],
        minWidth: 520,
        Component: function() { return null; },
      });
      client.addFilePanel({
        id: "wide-pdf",
        title: "Wide PDF",
        icon: "FileText",
        files: { extensions: ["pdf"] },
        minWidth: 600,
        Component: function() { return null; },
      });
      return function() {};
    }
  };
})`;

const TABS: WorkspaceTab[] = [
  { tabId: "tab-files", target: { kind: "files" }, createdAt: 1 },
  {
    tabId: "tab-ws",
    target: {
      kind: "plugin",
      pluginId: PLUGIN_ID,
      panelId: "wide-workspace",
      context: "workspace",
    },
    createdAt: 2,
  },
  {
    tabId: "tab-agent",
    target: {
      kind: "plugin",
      pluginId: PLUGIN_ID,
      panelId: "wide-agent",
      context: "agent",
      agentId: AGENT_ID,
    },
    createdAt: 3,
  },
  { tabId: "tab-file", target: { kind: "file", path: "docs/spec.pdf" }, createdAt: 4 },
];

let host: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: "min-width-test",
    reconnect: { enabled: false },
  });
  pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
  pluginRegistry.installCatalog(
    SERVER_ID,
    [
      {
        id: PLUGIN_ID,
        requirements: { paseo: ">=0.8.0" },
        clientBundle: CLIENT_BUNDLE,
      },
    ],
    { client, audio: { play: async () => 0 } },
  );
});

afterEach(async () => {
  if (root) {
    await act(async () => root?.unmount());
    root = null;
  }
  host?.remove();
  host = null;
  pluginRegistry.removeHost(SERVER_ID);
  pluginExecutionApprovals.clearHost(SERVER_ID);
});

it("resolves registered minWidth for workspace, agent, and file plugin panels in Explorer", async () => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);

  let resolvedMinWidth: number | undefined;

  function Probe({ activeTabId }: { activeTabId: string }) {
    const pane: SplitPane = {
      id: "explorer",
      tabIds: TABS.map((tab) => tab.tabId),
      focusedTabId: activeTabId,
    };
    resolvedMinWidth = useExplorerActivePanelMinWidth({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      pane,
      tabs: TABS,
    });
    return null;
  }

  await act(async () => {
    root?.render(<Probe activeTabId="tab-files" />);
  });
  expect(resolvedMinWidth).toBeUndefined();

  await act(async () => {
    root?.render(<Probe activeTabId="tab-ws" />);
  });
  expect(resolvedMinWidth).toBe(480);

  await act(async () => {
    root?.render(<Probe activeTabId="tab-agent" />);
  });
  expect(resolvedMinWidth).toBe(520);

  const plugin = pluginRegistry
    .getSnapshot()
    .find((entry) => entry.serverId === SERVER_ID && entry.id === PLUGIN_ID)!;
  const pdfContribution = plugin.filePanels[0]!;
  const pdfCandidate: FilePanel = {
    id: `plugin:${PLUGIN_ID}/${pdfContribution.id}`,
    builtin: false,
    files: pdfContribution.files,
    plugin,
    contribution: pdfContribution,
  };
  const choice = new FilePanelChoiceModel<FilePanel>({ remember: () => {} });
  const unregister = registerFilePanelChoice(
    { serverId: SERVER_ID, workspaceId: WORKSPACE_ID, tabId: "tab-file" },
    choice,
  );
  try {
    await act(async () => {
      root?.render(<Probe activeTabId="tab-file" />);
    });
    expect(resolvedMinWidth).toBeUndefined();

    await act(async () => {
      choice.observe({
        targetKey: "/repo:docs/spec.pdf",
        resolution: resolveFilePanel({
          file: { path: "docs/spec.pdf", kind: "binary" },
          candidates: [pdfCandidate, sourceFilePanel],
          associations: {},
        }),
        presentable: true,
        lineNavigation: null,
      });
    });
    expect(resolvedMinWidth).toBe(600);

    // Switching the file tab to built-in Source clears minWidth.
    await act(async () => {
      choice.observe({
        targetKey: "/repo:docs/spec.pdf",
        resolution: resolveFilePanel({
          file: { path: "docs/spec.pdf", kind: "text" },
          candidates: [pdfCandidate, sourceFilePanel],
          associations: {},
          choice: sourceFilePanel.id,
        }),
        presentable: true,
        lineNavigation: null,
      });
    });
    expect(resolvedMinWidth).toBeUndefined();
  } finally {
    unregister();
  }
});
