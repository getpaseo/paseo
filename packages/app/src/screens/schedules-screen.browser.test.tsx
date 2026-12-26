import { i18n } from "@/i18n/i18next";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { render, cleanup } from "@testing-library/react";
import type { CSSProperties } from "react";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, expect, test, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { defaultHostAppearance } from "@/hosts/appearance";
import type { HostProfile } from "@/types/host-connection";
import type { AggregatedSchedule } from "@/schedules/aggregated-schedules";
import { SchedulesScreen } from "./schedules-screen";

const screenFrame: CSSProperties = { display: "flex", flexDirection: "column", height: "100dvh" };
const insets = { top: 0, right: 0, bottom: 0, left: 0 };

const hosts = [
  { serverId: "studio", label: "Studio" },
  { serverId: "workshop", label: "Workshop" },
];

function schedule(
  input: Pick<
    AggregatedSchedule,
    "id" | "name" | "prompt" | "serverId" | "serverName" | "createdAt"
  >,
): AggregatedSchedule {
  return {
    cadence: { type: "cron", expression: "0 9 * * *" },
    target: { type: "new-agent", config: { provider: "codex", cwd: "/projects/orchard" } },
    status: "active",
    updatedAt: new Date().toISOString(),
    nextRunAt: null,
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    ...input,
  };
}

const schedules = [
  schedule({
    id: "digest",
    name: "Weekly digest",
    createdAt: "2026-12-02T00:00:00.000Z",
    prompt: "Summarize orchard changes.",
    serverId: "studio",
    serverName: "Studio",
  }),
  schedule({
    id: "backup",
    name: "Database backup",
    createdAt: "2026-12-03T00:00:00.000Z",
    prompt: "Check snapshot health." + " ".repeat(4096) + "blueprint",
    serverId: "workshop",
    serverName: "Workshop",
  }),
];

vi.mock("expo-router/react-navigation", () => ({ useIsFocused: () => true }));
vi.mock("@/components/headers/sidebar-menu-toggle", () => ({ SidebarMenuToggle: () => null }));
vi.mock("@/components/schedules/schedule-form-sheet", () => ({ ScheduleFormSheet: () => null }));
vi.mock("@/hooks/use-schedule-mutations", () => ({ useScheduleMutations: () => ({}) }));
vi.mock("@/hooks/use-aggregated-agents", () => ({ useAggregatedAgents: () => ({ agents: [] }) }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ projects: [] }) }));
vi.mock("@/hooks/use-schedules", () => ({
  useSchedules: () => ({
    loadState: { status: "loaded", data: schedules },
    hostWarnings: [],
    isError: false,
  }),
}));

function setHosts(profiles: HostProfile[]) {
  const store = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    markHostRegistryLoaded: () => void;
  };
  store.setHostsAndSync(profiles);
  store.markHostRegistryLoaded();
}

afterEach(() => {
  cleanup();
  setHosts([]);
});

function SchedulesTestFrame() {
  return (
    <PortalProvider>
      <SafeAreaInsetsContext.Provider value={insets}>
        <ViewportProvider>
          <div style={screenFrame}>
            <SchedulesScreen />
          </div>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>
      <FloatingPanelPortalHost />
    </PortalProvider>
  );
}

test("searches schedules in the selected host and status", async () => {
  await page.viewport(1280, 800);
  setHosts(
    hosts.map(({ serverId, label }) => ({
      serverId,
      label,
      appearance: defaultHostAppearance(),
      lifecycle: {},
      connections: [],
      preferredConnectionId: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    })),
  );
  const queryClient = new QueryClient();
  const fixture = (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <CoreRegistriesProvider>
          <SchedulesTestFrame />
        </CoreRegistriesProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
  render(fixture);
  const search = page.getByTestId("schedules-search");
  const digest = page.getByTestId("schedule-row-digest");
  const backup = page.getByTestId("schedule-row-backup");
  const empty = page.getByTestId("schedules-search-empty");

  await search.fill("orchad");
  const rows = page.getByTestId("schedules-list").getByTestId(/^schedule-row-/);
  await expect.element(rows.nth(0)).toHaveTextContent("Database backup");
  await expect.element(rows.nth(1)).toHaveTextContent("Weekly digest");
  await search.fill("blueprnit");
  await expect.element(empty).toBeVisible();
  await search.fill("blueprint");
  await expect.element(backup).toBeVisible();
  await expect.element(digest).not.toBeInTheDocument();

  await search.fill("  DIGEST orchard ");
  await expect.element(digest).toBeVisible();
  await expect.element(backup).not.toBeInTheDocument();
  await search.fill("dgi");
  await expect.element(empty).toBeVisible();
  await search.fill("  DGIEST sumarize ");
  await expect.element(digest).toBeVisible();
  await expect.element(backup).not.toBeInTheDocument();
  await page.screenshot({ path: ".vitest-screenshots/schedules-desktop-matches.png" });

  const hostFilter = page.getByTestId("schedules-host-filter-trigger");
  await hostFilter.click();
  await page.getByRole("option", { name: "Workshop" }).click();
  await expect.element(empty).toBeVisible();
  await hostFilter.click();
  await page.getByRole("option", { name: "All hosts" }).click();
  await expect.element(digest).toBeVisible();

  await page.getByTestId("schedules-filter-ended").click();
  await expect.element(empty).toBeVisible();
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByText("No ended schedules")).toBeVisible();
  await page.getByTestId("schedules-filter-active").click();

  await page.viewport(390, 844);
  await search.fill("unmatched");
  await expect.element(empty).toBeVisible();
  await page.screenshot({ path: ".vitest-screenshots/schedules-compact-no-matches.png" });
  await empty.getByRole("button", { name: "Clear search" }).click();
  await expect.element(search).toHaveValue("");
  await expect.element(backup).toBeVisible();
  await search.fill("summarizr");
  await expect.element(digest).toBeVisible();
  await expect.element(backup).not.toBeInTheDocument();
  await page.getByTestId("schedules-search-clear").click();
  await expect.element(backup).toBeVisible();
});
