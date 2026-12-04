/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { definePanel, registerPanel } from "@/panels/panel-registry";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import type { NewTabSelection } from "@/workspace-tabs/new-tab";
import {
  NewTabLauncherProvider,
  useWorkspaceTabLaunchCatalog,
  type WorkspaceTabLaunchGroup,
} from "./index";

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => false,
  };
});
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({ config: null }),
}));

const SERVER_ID = "server-launcher";
const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

describe("useWorkspaceTabLaunchCatalog plugin panel filtering", () => {
  const roots: Root[] = [];
  const containers: HTMLElement[] = [];

  beforeEach(() => {
    for (const kind of ["changes_tree", "working_diff", "files", "pull_request"] as const) {
      registerPanel(
        definePanel(kind, {
          component: () => null,
          presentation: {
            label: () => kind,
            subtitle: () => kind,
            tooltip: () => kind,
            icon: () => null,
          },
        }),
      );
    }
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    pluginExecutionApprovals.setDecision(SERVER_ID, "launcher-plugin", "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        {
          id: "launcher-plugin",
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const { z } = require("zod");
            const Component = () => null;
            return { default: function(client) {
              client.addWorkspacePanel({
                id: "no-params",
                title: "No Params",
                icon: "File",
                Component,
              });
              client.addWorkspacePanel({
                id: "optional-params",
                title: "Optional Params",
                icon: "File",
                params: z.object({ filter: z.string().default("open") }),
                identity: (p) => p.filter,
                Component,
              });
              client.addWorkspacePanel({
                id: "required-params",
                title: "Required Params",
                icon: "File",
                params: z.object({ prNumber: z.number() }),
                identity: (p) => String(p.prNumber),
                Component,
              });
              return function() {};
            }};
          })`,
        },
      ],
      { client: fakeDaemon, audio: { play: async () => 0 } },
    );
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => root.unmount());
    for (const container of containers.splice(0)) container.remove();
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    vi.unstubAllGlobals();
  });

  it("excludes panels whose params schema rejects {} and keeps parameterless or defaulted panels", async () => {
    let latestGroups: readonly WorkspaceTabLaunchGroup[] = [];
    const launched: NewTabSelection[] = [];

    function Probe() {
      latestGroups = useWorkspaceTabLaunchCatalog({
        serverId: SERVER_ID,
        purpose: "primary",
        host: "main",
        surface: "menu",
      });
      return null;
    }

    const container = document.createElement("div");
    containers.push(container);
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);

    const createLauncherValue = () => ({
      showChanges: false,
      showPullRequest: false,
      showBrowser: false,
      terminalDisabled: false,
      launch: (selection: NewTabSelection) => launched.push(selection),
    });
    const launcherValue = createLauncherValue();
    await act(async () => {
      root.render(
        <NewTabLauncherProvider value={launcherValue}>
          <Probe />
        </NewTabLauncherProvider>,
      );
    });

    const pluginGroup = latestGroups.find((group) => group.id === "plugin-panels");
    expect(pluginGroup?.items.map((item) => item.id)).toEqual([
      "plugin:launcher-plugin:no-params",
      "plugin:launcher-plugin:optional-params",
    ]);

    pluginGroup?.items[1]?.launch({ kind: "open" });
    expect(launched).toEqual([
      {
        kind: "target",
        target: {
          kind: "plugin",
          pluginId: "launcher-plugin",
          panelId: "optional-params",
          context: "workspace",
          params: { filter: "open" },
          identityKey: "open",
        },
      },
    ]);
  });
});
