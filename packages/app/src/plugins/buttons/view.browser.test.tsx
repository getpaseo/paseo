import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext, type EdgeInsets } from "react-native-safe-area-context";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { pluginButtonStore } from "./store";
import { PluginHeaderButtons } from "./view";
import type { InstalledPlugin } from "../types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => vi.stubGlobal("React", React));

const SERVER_ID = "host-buttons-view-test";
const WORKSPACE_ID = "ws-buttons-view-test";
const INSETS: EdgeInsets = { top: 0, right: 0, bottom: 0, left: 0 };

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];
const handles: Array<{ remove(): void }> = [];

function makePlugin(): InstalledPlugin {
  return {
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id: "buttons-view-plugin",
    serverId: SERVER_ID,
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: "buttons-view-test",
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
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspacePanels: [],
    filePanels: [],
    composerItems: [],
    timelineTransformers: [],
    timelineRenderers: [],
    composerPillItems: [],
    workspaceRowBadgeItems: [],
    newWorkspaceItems: [],
    actions: [],
    keybindings: [],
    attachmentSources: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    themes: [],
    chatFooterItems: [],
    notificationOpenHandlers: [],
  };
}

function renderTree(node: ReactNode, existing?: Mounted): Mounted {
  if (existing) {
    act(() =>
      existing.root.render(
        <CoreRegistriesProvider>
          <ToastProvider>
            <SafeAreaInsetsContext.Provider value={INSETS}>{node}</SafeAreaInsetsContext.Provider>
          </ToastProvider>
        </CoreRegistriesProvider>,
      ),
    );
    return existing;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const entry = { root, container };
  mounted.push(entry);
  return renderTree(node, entry);
}

afterEach(() => {
  for (const handle of handles.splice(0)) {
    act(() => handle.remove());
  }
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("PluginHeaderButtons", () => {
  beforeEach(() => {
    const workspace: WorkspaceDescriptor = {
      createdAt: null,
      lastUserMessageAt: null,
      id: WORKSPACE_ID,
      projectId: "project-buttons-test",
      projectDisplayName: "Buttons Project",
      projectRootPath: "/tmp/buttons-workspace",
      workspaceDirectory: "/tmp/buttons-workspace",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      diffStat: null,
      scripts: [],
      statusEnteredAt: null,
      archivingAt: null,
    };
    seedSessionHosts([SERVER_ID]);
    seedSessionWorkspaces(SERVER_ID, new Map([[WORKSPACE_ID, workspace]]));
  });

  it("closes stored open state when its retained panel becomes inactive and does not reopen", () => {
    const plugin = makePlugin();
    handles.push(
      pluginButtonStore.addHeaderButton(plugin, {
        id: "menu-btn",
        workspaceId: WORKSPACE_ID,
        button: {
          title: "Plugin Actions",
          icon: () => <Text>Icon</Text>,
          behavior: {
            kind: "menu",
            items: [
              {
                kind: "item",
                id: "run",
                title: "Run Item",
                behavior: { kind: "action", onPress: () => undefined },
              },
            ],
          },
        },
      }),
    );

    const view = renderTree(
      <RetainedPanelActivity active>
        <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
      </RetainedPanelActivity>,
    );

    const trigger = view.container.querySelector('[aria-label="Plugin Actions"]');
    expect(trigger).not.toBeNull();
    act(() => {
      (trigger as HTMLElement).click();
    });
    expect(pluginButtonStore.getSnapshot()[0]?.open).toBe(true);
    expect(document.body.textContent).toContain("Run Item");

    renderTree(
      <RetainedPanelActivity active={false}>
        <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
      </RetainedPanelActivity>,
      view,
    );
    expect(pluginButtonStore.getSnapshot()[0]?.open).toBe(false);
    expect(document.body.textContent).not.toContain("Run Item");

    renderTree(
      <RetainedPanelActivity active>
        <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
      </RetainedPanelActivity>,
      view,
    );
    expect(pluginButtonStore.getSnapshot()[0]?.open).toBe(false);
    expect(document.body.textContent).not.toContain("Run Item");
  });

  it("keeps an active copy open when an inactive retained duplicate is mounted", () => {
    const plugin = makePlugin();
    handles.push(
      pluginButtonStore.addHeaderButton(plugin, {
        id: "dup-menu-btn",
        workspaceId: WORKSPACE_ID,
        button: {
          title: "Duplicate Safe Menu",
          icon: () => <Text>Icon</Text>,
          behavior: {
            kind: "menu",
            items: [
              {
                kind: "item",
                id: "only-once",
                title: "Single Popover Item",
                behavior: { kind: "action", onPress: () => undefined },
              },
            ],
          },
        },
      }),
    );

    const view = renderTree(
      <>
        <RetainedPanelActivity active={false}>
          <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
        </RetainedPanelActivity>
        <RetainedPanelActivity active>
          <PluginHeaderButtons serverId={SERVER_ID} workspaceId={WORKSPACE_ID} />
        </RetainedPanelActivity>
      </>,
    );

    const triggers = view.container.querySelectorAll('[aria-label="Duplicate Safe Menu"]');
    expect(triggers.length).toBe(2);
    act(() => {
      (triggers[1] as HTMLElement).click();
    });
    expect(pluginButtonStore.getSnapshot()[0]?.open).toBe(true);
    const matches = (document.body.textContent ?? "").match(/Single Popover Item/g) ?? [];
    expect(matches.length).toBe(1);
  });
});
