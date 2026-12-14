import { describe, expect, it } from "vitest";
import { sourceFilePanel } from "@/file-panels/catalog";
import type { PluginFilePanel } from "@/file-panels/panels";
import { runPluginClientBundle } from "@/plugins/evaluate";
import type { InstalledPlugin } from "@/plugins/types";
import { resolveActiveExplorerPanelMinWidth } from "./active-panel-min-width";

function createTestPlugin(): InstalledPlugin {
  const evaluated = runPluginClientBundle(
    { serverId: "srv", pluginId: "min-width-plugin" },
    `(function() {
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
    })`,
    {
      i18n: {} as never,
      playAudio: async () => {},
      recordAudio: async () => {},
      paseo: {} as never,
      rpc: (async () => null) as never,
      openSettings: () => {},
      openScreen: () => {},
      openSurface: () => {},
      composers: (() => []) as never,
      openPanel: () => {},
      workspaceLayout: (() => ({})) as never,
      subscribe: (() => ({ close: () => {} })) as never,
      addComposerPill: () => ({ update: () => {}, remove: () => {} }),
      addHeaderButton: () => ({ update: () => {}, remove: () => {} }),
      hosts: {} as never,
    },
  );
  return {
    ...evaluated,
    lifetime: new AbortController(),
    locale: "en",
    i18n: {} as never,
    paseo: {} as never,
    invoke: async () => null,
    subscribe: (() => () => {}) as never,
    serverId: "srv",
    clientBundle: "",
    queryClient: {} as never,
  };
}

describe("resolveActiveExplorerPanelMinWidth", () => {
  it("resolves minWidth across plugin workspace, agent, and file panels", () => {
    const plugin = createTestPlugin();
    const pdfContribution = plugin.filePanels[0]!;
    const pdfPanel: PluginFilePanel = {
      id: `plugin:${plugin.id}/${pdfContribution.id}`,
      builtin: false,
      files: pdfContribution.files,
      plugin,
      contribution: pdfContribution,
    };

    expect(
      resolveActiveExplorerPanelMinWidth({
        target: { kind: "files" },
        plugin: null,
        filePanel: null,
      }),
    ).toBeUndefined();

    expect(
      resolveActiveExplorerPanelMinWidth({
        target: {
          kind: "plugin",
          pluginId: plugin.id,
          panelId: "wide-workspace",
          context: "workspace",
        },
        plugin,
        filePanel: null,
      }),
    ).toBe(480);

    expect(
      resolveActiveExplorerPanelMinWidth({
        target: {
          kind: "plugin",
          pluginId: plugin.id,
          panelId: "wide-agent",
          context: "agent",
          agentId: "agent-1",
        },
        plugin,
        filePanel: null,
      }),
    ).toBe(520);

    expect(
      resolveActiveExplorerPanelMinWidth({
        target: { kind: "file", path: "docs/spec.pdf" },
        plugin: null,
        filePanel: pdfPanel,
      }),
    ).toBe(600);

    expect(
      resolveActiveExplorerPanelMinWidth({
        target: { kind: "file", path: "docs/spec.pdf" },
        plugin: null,
        filePanel: sourceFilePanel,
      }),
    ).toBeUndefined();
  });
});
