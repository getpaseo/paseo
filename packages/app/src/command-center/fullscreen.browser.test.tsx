import React, { useCallback, useMemo, useState } from "react";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import X from "lucide-react-native/icons/x";
import { I18nextProvider, useTranslation } from "react-i18next";
import { ActivityIndicator, Dimensions, Text, View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { type ArchivedWorkspace, useArchivedWorkspaceSearch } from "@/archived-workspaces";
import { FloatingButton } from "@/components/ui/floating-action-button";
import { FloatingBar, FloatingBarRow, floatingBarClearance } from "@/components/ui/floating-bar";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { SearchField } from "@/components/ui/search-field";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import type { HostProfile } from "@/types/host-connection";
import { CommandCenterResultRow } from "./command-center";
import { CommandCenterFullscreen, type CommandCenterResultsFrame } from "./fullscreen";
import { createCommandCenterInteraction } from "./interaction";
import { CommandCenterPhoneResults } from "./phone-results";
import {
  type CommandCenterListRow,
  type CommandCenterWorkspaceResult,
  projectCommandCenterRows,
} from "./results";
import { CommandCenterRowStateProvider } from "./row-state";
import { buildCommandCenterSections, type CommandCenterSectionTitles } from "./sections";
import { createWorkspaceRanker } from "./workspace-search";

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
const SCOPE_BAR_STYLE = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  paddingHorizontal: 16,
  gap: 8,
};
const SECTION_HEADER_STYLE = {
  height: 32,
  justifyContent: "center" as const,
  paddingHorizontal: 16,
};
const STATUS_STYLE = {
  width: 14,
  height: 14,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const FOOTER_STYLE = {
  paddingHorizontal: 16,
  paddingVertical: 10,
  fontSize: 12,
  opacity: 0.7,
};
const EMPTY_STYLE = {
  padding: 24,
  textAlign: "center" as const,
};
const LIST_METRICS = {
  singleLineRow: 44,
  twoLineRow: 58,
  threeLineRow: 74,
  sectionTitle: 32,
  sectionDivider: 17,
} as const;
const EMPTY_CONTRIBUTIONS = [] as const;
const NO_FILES = [] as const;
const NO_AGENTS = [] as const;
const ACTIVE_AT = new Date("2026-12-02T10:00:00.000Z");
const NOOP = () => {};

const SECTION_TITLES: CommandCenterSectionTitles = {
  recentWorkspaces: "Recent",
  workspaces: "Workspaces",
  archived: "Archived",
  files: "Files",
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

function createFakeArchiveClient(requests: PendingRequest[]) {
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1/cc-fullscreen",
    clientId: "command-center-fullscreen-browser-test",
    reconnect: { enabled: false },
  });
  Object.assign(client, {
    observeEvents: () => ({
      subscriptionId: "events-cc-fullscreen",
      ready: Promise.resolve({ subscriptionId: "events-cc-fullscreen" }),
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

function toArchivedWorkspaceRow(workspace: ArchivedWorkspace): CommandCenterWorkspaceResult {
  const title = workspace.name ?? workspace.branch ?? workspace.workspaceId;
  return {
    kind: "workspace",
    id: `workspace:${workspace.serverId}:${workspace.workspaceId}`,
    title,
    subtitle: `paseo · ${workspace.branch ?? ""}`,
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    project: { viewKey: "prj-1", name: "paseo", iconDataUri: null },
    changeRequestNumber: null,
    activityAt: new Date(workspace.archivedAt),
    agents: [],
    matchedAgent: null,
    archived: true,
    background: false,
    run: NOOP,
    openAgent: NOOP,
  };
}

function createActiveWorkspaceRows(): CommandCenterWorkspaceResult[] {
  return [
    {
      kind: "workspace",
      id: `workspace:${SERVER_ID}:active-1`,
      title: "Billing dashboard",
      subtitle: "paseo · feat/billing",
      serverId: SERVER_ID,
      workspaceId: "active-1",
      project: { viewKey: "prj-1", name: "paseo", iconDataUri: null },
      changeRequestNumber: null,
      activityAt: ACTIVE_AT,
      agents: [],
      matchedAgent: null,
      archived: false,
      background: false,
      run: NOOP,
      openAgent: NOOP,
    },
  ];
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

function EnvironmentProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: React.ReactNode;
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
          <ViewportProvider>
            <KeyboardProvider>
              <KeyboardShiftProvider>{children}</KeyboardShiftProvider>
            </KeyboardProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

function ScopeTabsBar() {
  return (
    <View style={SCOPE_BAR_STYLE}>
      <Text>Workspaces</Text>
    </View>
  );
}

function SearchLoadingTrailing({ loading }: { loading: boolean }) {
  return (
    <View style={STATUS_STYLE} testID="command-center-file-search-status">
      {loading ? (
        <ActivityIndicator size="small" testID="command-center-file-search-loading" />
      ) : null}
    </View>
  );
}

function FullscreenFieldRow({
  query,
  onChangeQuery,
  loading,
}: {
  query: string;
  onChangeQuery: (next: string) => void;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const trailing = useMemo(() => <SearchLoadingTrailing loading={loading} />, [loading]);
  return (
    <FloatingBarRow>
      <SearchField
        testID="command-center-input"
        variant="floating"
        fullWidth
        value={query}
        onChangeText={onChangeQuery}
        placeholder={t("common.placeholders.search")}
        clearAccessibilityLabel={t("shell.commandCenter.clearSearch")}
        trailing={trailing}
      />
      <FloatingButton
        icon={X}
        accessibilityLabel={t("common.actions.close")}
        onPress={NOOP}
        testID="command-center-close"
      />
    </FloatingBarRow>
  );
}

function FullscreenSearchHarness() {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [interaction] = useState(() => createCommandCenterInteraction(NOOP));
  const [rankWorkspaces] = useState(createWorkspaceRanker);
  const archived = useArchivedWorkspaceSearch(query, { enabled: true });

  const activeWorkspaces = useMemo(createActiveWorkspaceRows, []);
  const warmArchivedRows = useMemo(
    () => archived.warmWorkspaces.map(toArchivedWorkspaceRow),
    [archived.warmWorkspaces],
  );
  const deepArchivedRows = useMemo(
    () => archived.workspaces.map(toArchivedWorkspaceRow),
    [archived.workspaces],
  );
  const sections = useMemo(
    () =>
      buildCommandCenterSections({
        tab: "workspaces",
        sublist: null,
        query,
        rankWorkspaces,
        workspaces: activeWorkspaces,
        warmArchivedWorkspaces: warmArchivedRows,
        archivedWorkspaces: deepArchivedRows,
        archivedMatchedByHost: archived.matchedByHost,
        showBackground: false,
        currentWorkspaceId: null,
        contributions: EMPTY_CONTRIBUTIONS,
        files: NO_FILES,
        archivedAgents: NO_AGENTS,
        titles: SECTION_TITLES,
      }),
    [
      activeWorkspaces,
      archived.matchedByHost,
      deepArchivedRows,
      query,
      rankWorkspaces,
      warmArchivedRows,
    ],
  );
  const projection = useMemo(
    () => projectCommandCenterRows(sections, LIST_METRICS, "bottom-up"),
    [sections],
  );

  const scopeBar = useMemo(() => <ScopeTabsBar />, []);
  const fieldRow = useMemo(
    () => <FullscreenFieldRow query={query} onChangeQuery={setQuery} loading={archived.pending} />,
    [archived.pending, query],
  );
  const empty = useMemo(
    () =>
      archived.pending ? null : (
        <Text style={EMPTY_STYLE} testID="command-center-empty">
          {t("shell.commandCenter.noMatches")}
        </Text>
      ),
    [archived.pending, t],
  );
  const footer = useMemo(
    () =>
      archived.pending ? (
        <Text style={FOOTER_STYLE} testID="command-center-searching-footer">
          {t("shell.commandCenter.searchingArchived")}
        </Text>
      ) : null,
    [archived.pending, t],
  );
  const renderRow = useCallback((row: CommandCenterListRow) => {
    if (row.kind === "section") {
      return (
        <View style={SECTION_HEADER_STYLE}>
          <Text>{row.title}</Text>
        </View>
      );
    }
    return <CommandCenterResultRow result={row.result} height={row.height} onSelect={NOOP} />;
  }, []);
  const renderResults = useCallback(
    (frame: CommandCenterResultsFrame) => (
      <CommandCenterRowStateProvider value={interaction}>
        <CommandCenterPhoneResults
          listRef={NOOP}
          rows={projection.rows}
          renderRow={renderRow}
          empty={empty}
          footer={footer}
          frame={frame}
          onViewportLength={NOOP}
          onTouchStart={NOOP}
          onEndReached={undefined}
        />
      </CommandCenterRowStateProvider>
    ),
    [empty, footer, interaction, projection.rows, renderRow],
  );

  return (
    <View style={PHONE_FRAME}>
      <CommandCenterFullscreen
        panelRef={NOOP}
        onRequestClose={NOOP}
        scopeBar={scopeBar}
        fieldRow={fieldRow}
        onListScroll={NOOP}
        onListScrollBeginDrag={NOOP}
      >
        {renderResults}
      </CommandCenterFullscreen>
    </View>
  );
}

async function mountFullscreenCommandCenter() {
  await page.viewport(390, 844);
  await expect.poll(() => Dimensions.get("window").width).toBe(390);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <EnvironmentProviders queryClient={queryClient}>
      <FullscreenSearchHarness />
    </EnvironmentProviders>,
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
  });

  afterEach(() => {
    syncTestHosts([]);
    useSessionStore.getState().clearSession(SERVER_ID);
    cleanup();
  });

  it("places row 0 right above the floating search bar (~12px) with zero scrim dim", async () => {
    const view = await mountFullscreenCommandCenter();
    await resolveArchiveRequest(requests, undefined, { workspaces: [], hasMore: false });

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

  it("shows warm hits at near end, Searching archived at far end, no No matches, and 0px shift on deep arrival", async () => {
    const view = await mountFullscreenCommandCenter();
    await resolveArchiveRequest(requests, undefined, {
      workspaces: [archivedPayload("warm-1", "Billing cleanup", "2026-12-01T10:00:00.000Z")],
      hasMore: true,
    });

    const input = await view.findByTestId("command-center-input");
    await userEvent.fill(input, "billing");

    const activeRow = await view.findByTestId("command-center-workspace-srv-1:active-1");
    const warmRow = await view.findByTestId("command-center-workspace-srv-1:warm-1");
    const footer = await view.findByTestId("command-center-searching-footer");

    expect(footer.textContent).toBe("Searching archived…");
    expect(view.getByTestId("command-center-file-search-loading")).toBeTruthy();
    expect(view.queryByTestId("command-center-empty")).toBeNull();

    // Inverted list: active row sits closest to the bottom bar, warm above it, footer at far end above warm.
    await waitFor(() => {
      expect(activeRow.getBoundingClientRect().top).toBeGreaterThan(
        warmRow.getBoundingClientRect().top,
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
