import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { InstalledPlugin } from "../types";
import { findActiveSidebarView, sidebarViews } from "./catalog";

function makePlugin(
  id: string,
  serverId: string,
  views: Array<{ id: string; title: string }>,
): InstalledPlugin {
  return {
    id,
    serverId,
    clientBundle: "bundle",
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `sidebar-view-catalog-test-${id}-${serverId}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    settingsScreens: [],
    surfaces: [],
    sidebarViews: views.map((view) => ({ ...view, Component: () => null })),
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    attachmentSources: [],
    themes: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}

describe("sidebar view catalog", () => {
  it("deduplicates views by plugin and view id across hosts", () => {
    const entries = sidebarViews([
      makePlugin("alpha", "host-1", [
        { id: "board", title: "Board" },
        { id: "inbox", title: "Inbox" },
      ]),
      makePlugin("alpha", "host-2", [{ id: "board", title: "Board (duplicate host)" }]),
      makePlugin("beta", "host-2", [{ id: "board", title: "Beta Board" }]),
    ]);

    expect(entries.map((entry) => ({ id: entry.id, title: entry.title }))).toEqual([
      { id: "alpha/board", title: "Board" },
      { id: "alpha/inbox", title: "Inbox" },
      { id: "beta/board", title: "Beta Board" },
    ]);
  });

  it("resolves the active sidebar view only when ready, non-default, and installed", () => {
    const entries = sidebarViews([
      makePlugin("alpha", "host-1", [{ id: "board", title: "Board" }]),
    ]);

    expect(findActiveSidebarView(entries, { status: "loading" })).toBeNull();
    expect(
      findActiveSidebarView(entries, { status: "error", error: new Error("boom") }),
    ).toBeNull();
    expect(findActiveSidebarView(entries, { status: "ready", selection: "default" })).toBeNull();
    expect(
      findActiveSidebarView(entries, { status: "ready", selection: "alpha/missing" }),
    ).toBeNull();
    expect(findActiveSidebarView(entries, { status: "ready", selection: "alpha/board" })?.id).toBe(
      "alpha/board",
    );
  });
});
