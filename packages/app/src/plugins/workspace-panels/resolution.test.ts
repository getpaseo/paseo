import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "../types";
import { agent } from "../client-state/fixtures";
import { hasWorkspacePanelAgent, resolvePluginWorkspacePanel } from "./resolution";
import { emptyPluginContributions } from "../empty-contributions";

describe("workspace panel agent availability", () => {
  it("requires an existing agent in the panel workspace and falls back to retained details", () => {
    const local = { ...agent, workspaceId: "workspace-1" };
    const session = {
      agents: new Map([[local.id, local]]),
      agentDetails: new Map([[local.id, local]]),
    };
    expect(hasWorkspacePanelAgent(session, local.id, "workspace-2")).toBe(false);
    expect(hasWorkspacePanelAgent(session, local.id, "workspace-1")).toBe(true);
    session.agents.clear();
    expect(hasWorkspacePanelAgent(session, local.id, "workspace-1")).toBe(true);
    session.agentDetails.clear();
    expect(hasWorkspacePanelAgent(session, local.id, "workspace-1")).toBe(false);
  });
});

function installed(): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    id: "review",
    serverId: "host-1",
    clientBundle: "bundle",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: {} as InstalledPlugin["paseo"],
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => {},
    workspacePanels: [
      {
        id: "details",
        title: "Details",
        icon: "Scan",
        context: "workspace",
        locations: ["workspace"],
        Component: () => null,
      },
    ],
  };
}

describe("plugin workspace panel resolution", () => {
  it("resolves only the exact plugin, panel, and context", () => {
    const plugin = installed();
    expect(
      resolvePluginWorkspacePanel(plugin, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "workspace",
      })?.title,
    ).toBe("Details");
    expect(
      resolvePluginWorkspacePanel(plugin, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "agent",
        agentId: "agent-1",
      }),
    ).toBeNull();
  });

  it("returns unavailable after the installation disappears", () => {
    expect(
      resolvePluginWorkspacePanel(null, {
        kind: "plugin",
        pluginId: "review",
        panelId: "details",
        context: "workspace",
      }),
    ).toBeNull();
  });
});
