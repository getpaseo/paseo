import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ArchivedWorkspacePayload } from "@getpaseo/protocol/messages";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Dimensions, View } from "react-native";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FloatingBar, FloatingBarRow, floatingBarClearance } from "@/components/ui/floating-bar";
import { FloatingButton } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "@/components/ui/floating-control";
import { SearchField } from "@/components/ui/search-field";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import X from "lucide-react-native/icons/x";
import { CommandCenter } from "./command-center";
import { CommandCenterPhoneResults } from "./phone-results";
import { CommandCenterProvider } from "./provider";
import { projectCommandCenterRows, type CommandCenterListRow } from "./results";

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

const state = vi.hoisted(() => ({
  activeWorkspaces: [] as Array<{
    id: string;
    title: string;
    branch: string;
    statusEnteredAt: Date;
  }>,
  requests: [] as PendingRequest[],
  navigated: [] as string[],
}));

vi.mock("@/constants/presentation", () => ({
  allowsInlineWorkspaceRename: false,
  usesCompactBottomSheet: true,
  usesDesktopPopoverSpacing: false,
  showsSidebarServiceStatus: false,
  initialUiBaseFontSize: 15,
  initialContentFontSize: 16,
  usesMobileContentFontMigration: true,
  composerMinInputHeight: 30,
}));

vi.mock("@/archived-workspaces/internal/live-hosts", () => ({
  archivedWorkspacesQueryKey: (serverId: string) => ["archivedWorkspaces", serverId] as const,
  refreshArchivedWorkspaces: vi.fn(),
  useArchiveListingServerIds: () => ["srv-1"],
  useArchiveHosts: () => [
    {
      serverId: "srv-1",
      client: {
        listArchivedWorkspaces: (options: { query?: string; signal?: AbortSignal }) =>
          new Promise<{ workspaces: ArchivedWorkspacePayload[]; hasMore: boolean }>(
            (resolve, reject) => {
              state.requests.push({ query: options.query, signal: options.signal, resolve });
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
      },
    },
  ],
}));

vi.mock("@/hooks/use-projects", () => ({
  useProjects: () => ({
    isLoading: false,
    projects: [
      {
        viewKey: "prj-1",
        projectName: "paseo",
        hosts: [
          {
            serverId: "srv-1",
            serverName: "Local",
            projectKey: "prj-1",
            repoRoot: "/tmp/paseo",
            workspaces: state.activeWorkspaces.map((w) => ({
              id: w.id,
              name: w.title,
              title: w.title,
              currentBranch: w.branch,
              changeRequestNumber: null,
              statusEnteredAt: w.statusEnteredAt,
              archivingAt: null,
              background: false,
            })),
          },
        ],
      },
    ],
  }),
}));

vi.mock("@/hooks/use-aggregated-agents", () => ({
  useAggregatedAgents: () => ({ agents: [], isInitialLoad: false }),
}));

vi.mock("@/hooks/use-agent-history", () => ({
  useAgentHistory: () => ({ agents: [], isLoading: false, isPreviousResults: false }),
}));

vi.mock("@/projects/icons", () => ({
  useProjectIcons: () => new Map(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  isHostRuntimeConnected: () => true,
  useHosts: () => [{ serverId: "srv-1", label: "Local" }],
  useHostRuntimeConnectionStatuses: () => new Map([["srv-1", "online"]]),
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => true,
  getHostRuntimeStore: () => ({ getClient: () => null }),
}));

vi.mock("@/stores/session-store-hooks", () => ({
  useHydratedWorkspaceServerIds: () => ["srv-1"],
  useWorkspaceDirectory: () => null,
}));

vi.mock("@/stores/navigation-active-workspace-store", () => ({
  useActiveWorkspaceSelection: () => null,
  navigateToWorkspace: (target: { serverId: string; workspaceId: string }) => {
    state.navigated.push(`${target.serverId}:${target.workspaceId}`);
  },
}));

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
const NOOP = () => {};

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
            <KeyboardProvider>{children}</KeyboardProvider>
          </ViewportProvider>
        </SafeAreaInsetsContext.Provider>
      </QueryClientProvider>
    </I18nextProvider>
  );
}

function FullscreenProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: React.ReactNode;
}) {
  return (
    <EnvironmentProviders queryClient={queryClient}>
      <KeyboardShiftProvider>
        <CoreRegistriesProvider>
          <CommandCenterProvider>{children}</CommandCenterProvider>
        </CoreRegistriesProvider>
      </KeyboardShiftProvider>
    </EnvironmentProviders>
  );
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

async function mountFullscreenCommandCenter() {
  await page.viewport(390, 844);
  await expect.poll(() => Dimensions.get("window").width).toBe(390);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <FullscreenProviders queryClient={queryClient}>
      <View style={PHONE_FRAME}>
        <CommandCenter />
      </View>
    </FullscreenProviders>,
  );
}

async function resolveArchiveRequest(
  query: string | undefined,
  payload: { workspaces: ArchivedWorkspacePayload[]; hasMore: boolean },
) {
  await waitFor(() =>
    expect(state.requests.find((request) => request.query === query)).toBeDefined(),
  );
  const request = state.requests.find((entry) => entry.query === query)!;
  await act(async () => {
    request.resolve(payload);
  });
}

describe("CommandCenterFullscreen layout and inverted search", () => {
  beforeEach(() => {
    state.activeWorkspaces = [
      {
        id: "active-1",
        title: "Billing dashboard",
        branch: "feat/billing",
        statusEnteredAt: new Date("2026-12-02T10:00:00.000Z"),
      },
    ];
    state.requests = [];
    state.navigated = [];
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
    cleanup();
  });

  it("places row 0 right above the floating search bar (~12px) with zero scrim dim", async () => {
    const view = await mountFullscreenCommandCenter();
    await resolveArchiveRequest(undefined, { workspaces: [], hasMore: false });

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
      { singleLineRow: 44, twoLineRow: 58, threeLineRow: 74, sectionTitle: 32, sectionDivider: 17 },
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
    await resolveArchiveRequest(undefined, {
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

    await resolveArchiveRequest("billing", {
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
