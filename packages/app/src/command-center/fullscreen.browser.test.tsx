import React from "react";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/data/query-client";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import X from "lucide-react-native/icons/x";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FloatingButton } from "@/components/ui/floating-action-button";
import { FloatingBar, FloatingBarRow, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { SearchField } from "@/components/ui/search-field";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { keepArchiveHead } from "@/test/archive-head";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";
import { CommandCenter } from "./command-center";
import { getCommandCenterListMetrics } from "./list-metrics";
import { CommandCenterPhoneResults } from "./phone-results";
import { CommandCenterProvider } from "./provider";
import { type CommandCenterListRow, projectCommandCenterRows } from "./results";

const QA_SCREENSHOT_DIR = (import.meta as { env?: Record<string, string | undefined> }).env
  ?.VITE_CC_QA_SCREENSHOT_DIR;

async function captureFullscreen(filename: string) {
  if (!QA_SCREENSHOT_DIR) return;
  await page.screenshot({ path: `${QA_SCREENSHOT_DIR}/${filename}` });
}

interface PendingRequest {
  query?: string;
  signal?: AbortSignal;
  resolve(value: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }): void;
}

const SERVER_ID = "srv-1";
const ZERO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };
const PHONE_FRAME = { position: "relative" as const, width: 390, height: 844 };
const LEGACY_FRAME = {
  nearEndClearance: floatingBarClearance(0, FLOATING_CONTROL_SIZE),
  list: { ListFooterComponent: <View /> },
};
const LEGACY_SECTION_STYLE = {
  height: 32,
  justifyContent: "center" as const,
  paddingHorizontal: 16,
};
const LEGACY_ROW_STYLE = {
  height: 58,
  justifyContent: "center" as const,
  paddingHorizontal: 16,
  backgroundColor: "#e9e9e9",
};
// The live CommandCenter scales its list metrics from the test theme's base
// size (pinned at 16 in the unistyles stub), so the centre-distance expectation
// below derives from the same metrics function instead of the baseline-size
// constants. LIST_METRICS stays the hand-fed legacy metrics for the fake list.
const LIVE_METRICS = getCommandCenterListMetrics(16, true);
const LIST_METRICS = {
  singleLineRow: 44,
  twoLineRow: 58,
  threeLineRow: 74,
  sectionTitle: 32,
  sectionDivider: 17,
} as const;
const NOOP = () => {};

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

function renderLegacyRow(row: CommandCenterListRow) {
  return row.kind === "section" ? (
    <View style={LEGACY_SECTION_STYLE}>
      <span>{row.title}</span>
    </View>
  ) : (
    <View testID="legacy-row-0" style={LEGACY_ROW_STYLE}>
      <span>{row.result.kind === "contribution" ? row.result.id : row.result.title}</span>
    </View>
  );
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
    <FullscreenProviders>
      <View style={PHONE_FRAME}>
        <CommandCenter compactBottomSheet />
      </View>
    </FullscreenProviders>,
  );
}

function centerOf(element: Element) {
  const box = element.getBoundingClientRect();
  return box.top + box.height / 2;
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

describe("CommandCenterFullscreen layout and inverted search", () => {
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

  afterEach(() => {
    useKeyboardShortcutsStore.setState({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    cleanup();
    queryClient.clear();
  });

  it("places row 0 right above the floating search bar (~12px) with zero scrim dim", async () => {
    const view = await mountFullscreenCommandCenter();

    const bar = await view.findByTestId("command-center-bar");
    const closeButton = await view.findByTestId("command-center-close");
    const rowContent = await view.findByTestId("command-center-workspace-srv-1:active-1");
    const rowButton = rowContent.closest("button") ?? rowContent;

    await waitFor(() => {
      const row0Rect = rowButton.getBoundingClientRect();
      const closeRect = closeButton.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      const gapAboveBar = closeRect.top - row0Rect.bottom;

      // Tighten gap to FLOATING_GAP (12px), never 48px SCRIM_OVERHANG.
      expect(gapAboveBar).toBeGreaterThanOrEqual(FLOATING_GAP - 2);
      expect(gapAboveBar).toBeLessThanOrEqual(FLOATING_GAP + 4);
      expect(Math.round(barRect.height)).toBe(
        floatingBarClearance(0, FLOATING_CONTROL_SIZE, FLOATING_GAP),
      );
      // FloatingBar scrim fades to 0 at barRect.top, so row 0 sits clear above any scrim dim.
      expect(barRect.top).toBeGreaterThanOrEqual(row0Rect.bottom - 1);
    });
    await captureFullscreen("mobile-fullscreen-after-bottom-gap.png");
  });

  it("shows legacy 48px overhang gap only when scrimOverhang defaults to FLOATING_CONTROL_SIZE", async () => {
    await page.viewport(390, 844);
    const sampleRows = projectCommandCenterRows(
      [
        {
          id: "workspaces",
          band: 0,
          rank: 0,
          title: "Workspaces",
          results: [
            {
              id: "sample-1",
              kind: "file",
              filePath: "sample-1",
              title: "Billing dashboard",
              subtitle: "paseo · feat/billing",
              run() {},
            },
          ],
        },
      ],
      LIST_METRICS,
      "bottom-up",
    ).rows;
    const view = render(
      <View style={PHONE_FRAME}>
        <CommandCenterPhoneResults
          listRef={NOOP}
          rows={sampleRows}
          listMetrics={LIST_METRICS}
          renderRow={renderLegacyRow}
          empty={null}
          frame={LEGACY_FRAME}
          onViewportLength={NOOP}
          onTouchStart={NOOP}
          onEndReached={undefined}
        />
        <FloatingBar bottomInset={0} contentHeight={FLOATING_CONTROL_SIZE} backdrop="surface0">
          <FloatingBarRow>
            <SearchField
              variant="floating"
              fullWidth
              value=""
              onChangeText={NOOP}
              placeholder="Search..."
              clearAccessibilityLabel="Clear search"
            />
            <FloatingButton
              testID="legacy-close"
              icon={X}
              accessibilityLabel="Close"
              onPress={NOOP}
            />
          </FloatingBarRow>
        </FloatingBar>
      </View>,
    );

    const row0 = await view.findByTestId("legacy-row-0");
    const closeButton = await view.findByTestId("legacy-close");
    await waitFor(() => {
      const gap = closeButton.getBoundingClientRect().top - row0.getBoundingClientRect().bottom;
      expect(gap).toBeGreaterThanOrEqual(FLOATING_CONTROL_SIZE - 2);
      expect(gap).toBeLessThanOrEqual(FLOATING_CONTROL_SIZE + 2);
    });
    await captureFullscreen("mobile-fullscreen-before-bottom-gap.png");
  });

  it("shows archived matches from the head at the near end, Searching archived at the far end, no No matches, and 0px shift when the host answers", async () => {
    keepArchiveHead(SERVER_ID, [
      archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
    ]);
    const view = await mountFullscreenCommandCenter();

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    const activeRow = await view.findByTestId("command-center-workspace-srv-1:active-1");
    const warmRow = await view.findByTestId("command-center-workspace-srv-1:warm-1");
    const footer = await view.findByTestId("command-center-searching-footer");

    expect(footer.textContent).toBe("Searching archived…");
    expect(view.getByTestId("command-center-file-search-loading")).toBeTruthy();
    expect(view.queryByTestId("command-center-empty")).toBeNull();

    // Inverted list: active row sits closest to the bottom bar, warm above it, footer at far end above warm.
    // The warm row's section appearing grows the Workspaces label from sectionTitle to sectionTitle +
    // sectionDivider, and LegendList moves the warm row a frame later. Read the baseline only once the
    // gap matches the metrics. Centers, because the archived row's test ID is on its whole slot and
    // the active row's on the content centered in it.
    await waitFor(() => {
      expect(centerOf(activeRow) - centerOf(warmRow)).toBe(
        LIVE_METRICS.twoLineRow + LIVE_METRICS.sectionTitle + LIVE_METRICS.sectionDivider,
      );
      expect(footer.getBoundingClientRect().top).toBeLessThan(warmRow.getBoundingClientRect().top);
    });
    await captureFullscreen("mobile-fullscreen-after-in-flight.png");

    const activeTopBefore = activeRow.getBoundingClientRect().top;
    const warmTopBefore = warmRow.getBoundingClientRect().top;

    await resolveArchiveRequest(requests, "billing", {
      workspaces: [
        archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z"),
        archivedPayload("deep-205", "Billing legacy 205", "2026-10-01T10:00:00.000Z"),
      ],
      hasMore: false,
    });

    const deepRow = await view.findByTestId("command-center-workspace-srv-1:deep-205");
    await waitFor(() => expect(view.queryByTestId("command-center-searching-footer")).toBeNull());

    // Zero layout shift on visible rows; #201+ deep tail appends toward far end (visually above warmRow).
    expect(activeRow.getBoundingClientRect().top).toBe(activeTopBefore);
    expect(warmRow.getBoundingClientRect().top).toBe(warmTopBefore);
    expect(deepRow.getBoundingClientRect().top).toBeLessThan(warmTopBefore);
    await captureFullscreen("mobile-fullscreen-after-settled.png");
  });
});
