import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import type { NewTabSelection } from "@/workspace-tabs/new-tab";
import { buildPluginWorkspaceTabLaunchItems } from "./index";
import { catalogFixture } from "@/plugins/catalog-fixture";

const SERVER_ID = "server-launcher";
const fakeDaemon = {
  observeEvents: () => ({
    ready: Promise.resolve({ subscriptionId: "events" }),
    subscribe: () => () => undefined,
    release: async () => undefined,
  }),
} as unknown as DaemonClient;

describe("buildPluginWorkspaceTabLaunchItems", () => {
  beforeEach(() => {
    pluginExecutionApprovals.setDecision(SERVER_ID, "launcher-plugin", "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        catalogFixture({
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
              client.addWorkspacePanel({
                id: "broken-identity",
                title: "Broken Identity",
                icon: "File",
                identity: () => {
                  throw new Error("identity boom");
                },
                Component,
              });
              return function() {};
            }};
          })`,
        }),
      ],
      { client: fakeDaemon, audio: { play: async () => 0 } },
    );
  });

  afterEach(() => {
    pluginRegistry.removeHost(SERVER_ID);
    pluginExecutionApprovals.clearHost(SERVER_ID);
    vi.restoreAllMocks();
  });

  it("excludes panels whose schema rejects {} and isolates throwing panels", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const launched: NewTabSelection[] = [];

    const items = buildPluginWorkspaceTabLaunchItems({
      plugins: pluginRegistry.getSnapshot(),
      serverId: SERVER_ID,
      host: "main",
      launchSelection: (selection) => () => launched.push(selection),
    });

    expect(items.map((item) => item.id)).toEqual([
      "plugin:launcher-plugin:no-params",
      "plugin:launcher-plugin:optional-params",
    ]);
    expect(warn).toHaveBeenCalledTimes(1);

    items[1]?.launch({ kind: "open" });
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
