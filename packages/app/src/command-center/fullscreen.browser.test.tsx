import React from "react";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/data/query-client";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { keepArchiveHead } from "@/test/archive-head";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { TestNavigationRouter } from "@/navigation/route-location/testing";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  getLastWorkspaceSelection,
  recordCommittedWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { CommandCenter } from "./command-center";
import type { CommandCenterContribution } from "./contributions";
import { CommandCenterProvider, useCommandCenterActions } from "./provider";

interface PendingRequest {
  query?: string;
  signal?: AbortSignal;
  resolve(value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }): void;
}

const SERVER_ID = "srv-1";
const ZERO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };
const DUO_PORTRAIT_INSETS = { top: 26, right: 84, bottom: 26, left: 0 };
const PHONE_FRAME = { position: "relative" as const, width: 390, height: 844 };
const TEST_SUBLIST_ACTIONS: readonly CommandCenterContribution[] = [
  {
    id: "test-themes-action",
    group: "actions",
    groupRank: 0,
    rank: 0,
    keywords: [],
    visibility: "always",
    presentation: { kind: "action", title: "Change theme" },
    sublist: {
      kind: "items",
      id: "test-themes",
      title: "Change theme",
      placeholder: "Search themes...",
      items: [],
    },
  },
];

function TestSublistRegistrar() {
  useCommandCenterActions({
    sourceId: "test-sublist",
    enabled: true,
    actions: TEST_SUBLIST_ACTIONS,
  });
  return null;
}

const TOUCH_POINTER = createNativePointerCapabilitiesSource();
const FINE_POINTER_SNAP = { finePointer: true, touchScreen: false } as const;
const FINE_POINTER: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAP,
  hasTouchPrimaryPointer: () => false,
  subscribe: () => () => undefined,
};

function syncTestHosts(serverIds: readonly string[]) {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
  };
  store.setHostsAndSync(
    serverIds.map((serverId) => ({
      serverId,
      label: "Local",
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    })),
  );
  store.markHostRegistryLoaded();
}

function setHostRuntimeState(
  serverId: string,
  patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Missing controller for ${serverId}`);
  (
    controller as unknown as {
      updateSnapshot: (
        next: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot(patch);
}

function activeWorkspaceDescriptor(): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "active-1",
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/tmp/paseo",
    workspaceDirectory: "/tmp/paseo",
    worktreeSlug: "feat/billing",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "Billing dashboard",
    status: "done",
    diffStat: null,
    scripts: [],
    statusEnteredAt: new Date("2026-12-02T10:00:00.000Z"),
    archivingAt: null,
    background: false,
  };
}

function createFakeArchiveClient(requests: PendingRequest[]) {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/cc-fullscreen",
    clientId: "command-center-fullscreen-browser-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    // A host that keeps no archive heads, so a head an earlier test held is not read here.
    getLastServerInfoMessage: () => ({ features: { workspaceArchiveList: true } }),
    observeEvents: () => ({
      subscriptionId: "events-cc-fullscreen",
      ready: Promise.resolve({ subscriptionId: "events-cc-fullscreen" }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    listProjects: async () => ({
      requestId: "projects",
      projects: [
        {
          id: "prj-1",
          projectKey: "prj-1",
          name: "paseo",
          customName: null,
          rootPath: "/tmp/paseo",
          kind: "git" as const,
        },
      ],
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    fetchWorkspaces: async () => ({
      requestId: "workspaces",
      entries: [activeWorkspaceDescriptor()],
      emptyProjects: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeWorkspaces: () => ({
      subscriptionId: "workspaces-cc-fullscreen",
      ready: Promise.resolve({
        subscriptionId: "workspaces-cc-fullscreen",
        entries: [activeWorkspaceDescriptor()],
        emptyProjects: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    fetchAgents: async () => ({
      requestId: "agents",
      entries: [],
      pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      totalCount: 0,
      hasMore: false,
      oldestCursor: null,
      newestCursor: null,
      sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
    }),
    observeAgents: () => ({
      subscriptionId: "agents-cc-fullscreen",
      ready: Promise.resolve({
        subscriptionId: "agents-cc-fullscreen",
        entries: [],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        totalCount: 0,
        hasMore: false,
        oldestCursor: null,
        newestCursor: null,
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      subscribe: () => () => undefined,
      release: async () => undefined,
    }),
    listArchivedWorkspaces: (options: { query?: string; signal?: AbortSignal }) =>
      new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
        (resolve, reject) => {
          requests.push({ query: options.query, signal: options.signal, resolve });
          if (options.signal) {
            if (options.signal.aborted) {
              reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
              return;
            }
            options.signal.addEventListener(
              "abort",
              () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })),
              { once: true },
            );
          }
        },
      ),
  });
  return client;
}

function archivedPayload(id: string, name: string, archivedAt: string): ArchivedWorkspacePayload {
  return {
    workspaceId: id,
    projectId: "prj-1",
    projectName: "paseo",
    name,
    branch: "main",
    archivedAt,
    agents: [{ id: `${id}-agent`, title: null, provider: "mock" }],
  };
}

/** The archive search reads the app's query cache, so the tests provide the app's own client. */
function EnvironmentProviders({ children }: { children: React.ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
          <ViewportProvider>
            <KeyboardProvider>{children}</KeyboardProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

function FullscreenProviders({ children }: { children: React.ReactNode }) {
  return (
    <EnvironmentProviders>
      <KeyboardShiftProvider>
        <CoreRegistriesProvider>
          <CommandCenterProvider>{children}</CommandCenterProvider>
        </CoreRegistriesProvider>
      </KeyboardShiftProvider>
    </EnvironmentProviders>
  );
}

async function mountFullscreenCommandCenter() {
  await page.viewport(390, 844);
  await expect.poll(() => Dimensions.get("window").width).toBe(390);
  return render(
    <TestNavigationRouter
      initialPathname="/"
      onCommitActiveWorkspace={recordCommittedWorkspaceSelection}
    >
      <FullscreenProviders>
        <View style={PHONE_FRAME}>
          <CommandCenter compactBottomSheet />
        </View>
      </FullscreenProviders>
    </TestNavigationRouter>,
  );
}

async function resolveArchiveRequest(
  requests: PendingRequest[],
  query: string | undefined,
  payload: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean },
) {
  await waitFor(() => expect(requests.find((request) => request.query === query)).toBeDefined());
  const request = requests.find((entry) => entry.query === query)!;
  await act(async () => {
    request.resolve(payload);
  });
}

describe("CommandCenterFullscreen inverted search", () => {
  let requests: PendingRequest[];

  beforeEach(async () => {
    requests = [];
    syncTestHosts([SERVER_ID]);
    await waitFor(() =>
      expect(useSessionStore.getState().sessions[SERVER_ID]?.hasRestoredCachedDirectory).toBe(true),
    );
    const client = createFakeArchiveClient(requests);
    setHostRuntimeState(SERVER_ID, {
      client,
      connectionStatus: "online",
      agentDirectoryStatus: "ready",
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
    });
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "Local",
      version: "0.20.3",
      features: { workspaceArchiveList: true },
    });
    seedSessionWorkspaces(SERVER_ID, new Map([["active-1", activeWorkspaceDescriptor()]]));
    useSessionStore.getState().setHasHydratedWorkspaces(SERVER_ID, true);
    useSessionStore.getState().setAgents(SERVER_ID, new Map());

    useKeyboardShortcutsStore.setState({
      commandCenterOpen: true,
      commandCenterTab: "workspaces",
      commandCenterSublist: null,
    });
  });

  afterEach(async () => {
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    cleanup();
    queryClient.clear();
    if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
      await page.viewport(1280, 800);
    }
  });

  it("shows archived matches from the head immediately, Searching archived while pending, no No matches, and appends deep matches when the host answers", async () => {
    keepArchiveHead(SERVER_ID, [
      archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
    ]);
    const view = await mountFullscreenCommandCenter();

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    const activeRow = await view.findByTestId("command-center-workspace-srv-1:active-1");
    const warmRow = await view.findByTestId("command-center-workspace-srv-1:warm-1");
    const footer = await view.findByTestId("command-center-searching-footer");

    expect(activeRow).toBeTruthy();
    expect(warmRow).toBeTruthy();
    expect(footer.textContent).toBe("Searching archived…");
    expect(view.getByTestId("command-center-file-search-loading")).toBeTruthy();
    expect(view.queryByTestId("command-center-empty")).toBeNull();

    await resolveArchiveRequest(requests, "billing", {
      workspaces: [
        archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        archivedPayload("deep-205", "Billing legacy 205", "2026-10-01T10:00:00.000Z"),
      ],
      hasMore: false,
    });

    const deepRow = await view.findByTestId("command-center-workspace-srv-1:deep-205");
    expect(deepRow).toBeTruthy();
    await waitFor(() => expect(view.queryByTestId("command-center-searching-footer")).toBeNull());
    expect(view.getByTestId("command-center-workspace-srv-1:active-1")).toBeTruthy();
    expect(view.getByTestId("command-center-workspace-srv-1:warm-1")).toBeTruthy();

    // Navigating upward from the bottom-pinned field reaches warm-1 before deep-205.
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(view.queryByTestId("command-center-panel")).toBeNull());
    expect(getLastWorkspaceSelection()).toEqual({
      serverId: SERVER_ID,
      workspaceId: "warm-1",
    });
  });

  const DUO_COMMAND_CENTER_FRAMES = {
    portrait: { position: "relative" as const, width: 466, height: 678 },
    landscape: { position: "relative" as const, width: 678, height: 466 },
  } as const;

  function DuoFullscreenProviders({
    insets,
    children,
  }: {
    insets: { top: number; right: number; bottom: number; left: number };
    children: React.ReactNode;
  }) {
    return (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <SafeAreaInsetsContext.Provider value={insets}>
            <ViewportProvider>
              <KeyboardProvider>{children}</KeyboardProvider>
            </ViewportProvider>
          </SafeAreaInsetsContext.Provider>
        </QueryClientProvider>
      </I18nextProvider>
    );
  }

  function DuoFullscreenOverlayProviders({ children }: { children: React.ReactNode }) {
    return (
      <KeyboardShiftProvider>
        <CoreRegistriesProvider>
          <CommandCenterProvider>{children}</CommandCenterProvider>
        </CoreRegistriesProvider>
      </KeyboardShiftProvider>
    );
  }

  function expectPillChrome(el: HTMLElement, mode: "pill" | "bare") {
    expect(getComputedStyle(el).borderTopWidth).toBe(mode === "pill" ? "1px" : "0px");
    const height = Math.round(el.getBoundingClientRect().height);
    if (mode === "pill") expect(height).toBe(FLOATING_CONTROL_SIZE);
    else expect(height).not.toBe(FLOATING_CONTROL_SIZE);
  }

  function DuoFullscreenHarness({
    insets,
    frameStyle,
    pointer = TOUCH_POINTER,
  }: {
    insets: { top: number; right: number; bottom: number; left: number };
    frameStyle: (typeof DUO_COMMAND_CENTER_FRAMES)[keyof typeof DUO_COMMAND_CENTER_FRAMES];
    pointer?: PointerCapabilitiesSource;
  }) {
    return (
      <PointerCapabilitiesProvider value={pointer}>
        <TestNavigationRouter
          initialPathname="/"
          onCommitActiveWorkspace={recordCommittedWorkspaceSelection}
        >
          <DuoFullscreenProviders insets={insets}>
            <DuoFullscreenOverlayProviders>
              <View style={frameStyle}>
                <TestSublistRegistrar />
                <CommandCenter compactBottomSheet />
              </View>
            </DuoFullscreenOverlayProviders>
          </DuoFullscreenProviders>
        </TestNavigationRouter>
      </PointerCapabilitiesProvider>
    );
  }

  const getWindowWidth = () => Dimensions.get("window").width;

  describe("CommandCenterFullscreen content-area clamping on folded Duo", () => {
    it.each([
      {
        name: "folded portrait (466x678, right inset 84)",
        width: 466,
        height: 678,
        insets: { top: 26, right: 84, bottom: 26, left: 0 },
        contentArea: { x: 0, width: 382 },
        frameStyle: DUO_COMMAND_CENTER_FRAMES.portrait,
      },
      {
        name: "folded landscape (678x466, left inset 84)",
        width: 678,
        height: 466,
        insets: { top: 26, right: 0, bottom: 26, left: 84 },
        contentArea: { x: 84, width: 594 },
        frameStyle: DUO_COMMAND_CENTER_FRAMES.landscape,
      },
    ])(
      "keeps scope bar, search bar, and close button inside contentArea on $name while backdrop spans full window",
      async (pose) => {
        await page.viewport(pose.width, pose.height);
        await expect.poll(getWindowWidth).toBe(pose.width);

        const view = render(
          <DuoFullscreenHarness insets={pose.insets} frameStyle={pose.frameStyle} />,
        );

        const panel = await view.findByTestId("command-center-panel");
        const scopeBar = await view.findByTestId("command-center-scope-bar");
        const bar = await view.findByTestId("command-center-bar");
        const closeButton = await view.findByTestId("command-center-close");

        const panelRect = panel.getBoundingClientRect();
        const scopeRect = scopeBar.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        const closeRect = closeButton.getBoundingClientRect();

        expect(Math.round(panelRect.left)).toBe(0);
        expect(Math.round(panelRect.width)).toBe(pose.width);

        expect(scopeRect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
        expect(scopeRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
        expect(barRect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
        expect(barRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
        expect(closeRect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
        expect(closeRect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);
      },
    );

    it("renders production sublist back and close controls as 48pt pills on touch and bare icons on pointer without VerticalBarSlot", async () => {
      await page.viewport(466, 678);
      await expect.poll(getWindowWidth).toBe(466);

      const view = render(
        <DuoFullscreenHarness
          insets={DUO_PORTRAIT_INSETS}
          frameStyle={DUO_COMMAND_CENTER_FRAMES.portrait}
          pointer={TOUCH_POINTER}
        />,
      );

      await view.findByTestId("command-center-panel");
      expect(view.queryByTestId("vertical-bar-slot")).toBeNull();
      expectPillChrome(await view.findByTestId("command-center-close-pill"), "pill");

      await userEvent.click(await view.findByTestId("command-center-tab-actions"));
      await userEvent.click(await view.findByText("Change theme"));

      expectPillChrome(await view.findByTestId("command-center-sublist-back-pill"), "pill");
      expectPillChrome(await view.findByTestId("command-center-close-pill"), "pill");

      view.rerender(
        <DuoFullscreenHarness
          insets={DUO_PORTRAIT_INSETS}
          frameStyle={DUO_COMMAND_CENTER_FRAMES.portrait}
          pointer={FINE_POINTER}
        />,
      );

      expectPillChrome(await view.findByTestId("command-center-sublist-back-pill"), "bare");
      expectPillChrome(await view.findByTestId("command-center-close-pill"), "bare");
    });
  });
});
