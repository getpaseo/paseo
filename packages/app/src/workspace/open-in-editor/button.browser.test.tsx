import React, { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import type { DesktopEditorOpenTargetInput, DesktopEditorTargetDescriptor } from "@/desktop/host";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { WorkspaceOpenInEditorButton } from "./button";

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => null,
  getHostRuntimeConnectionStatusSince: () => null,
  useHostRuntimeClient: () => null,
  useHostRuntimeIsConnected: () => false,
  useHostRuntimeConnectionStatus: () => "disconnected",
  useHostRuntimeConnectionStatuses: () => ({}),
  useHostRuntimeStore: () => null,
}));

vi.mock("@/git/use-status-query", () => ({
  useCheckoutStatusQuery: () => ({ status: null }),
}));

vi.mock("@/git/use-pr-status-query", () => ({
  useCheckoutPrStatusQuery: () => ({ resolvedForge: null }),
}));

vi.mock("@/utils/open-external-url", () => ({
  openExternalUrl: vi.fn(),
}));

const DESKTOP_TARGETS: DesktopEditorTargetDescriptor[] = [
  { id: "vscode", label: "VS Code", kind: "editor", icon: { kind: "symbol", name: "terminal" } },
  {
    id: "rustrover",
    label: "RustRover",
    kind: "editor",
    icon: { kind: "symbol", name: "terminal" },
  },
  { id: "webstorm", label: "WebStorm", kind: "editor", icon: { kind: "symbol", name: "terminal" } },
  {
    id: "file-manager",
    label: "Files",
    kind: "file-manager",
    icon: { kind: "symbol", name: "folder" },
  },
];

const INITIAL_SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 1280, height: 720 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

const mockOpenTarget = vi.fn<(input: DesktopEditorOpenTargetInput) => Promise<void>>();

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let queryClient: QueryClient | null = null;
let previousDesktopBridge: Window["paseoDesktop"];

function TestProviders({
  client,
  children,
}: PropsWithChildren<{ client: QueryClient }>): React.ReactElement {
  return (
    <SafeAreaProvider initialMetrics={INITIAL_SAFE_AREA_METRICS}>
      <ViewportProvider>
        <PortalProvider>
          <I18nextProvider i18n={i18n}>
            <QueryClientProvider client={client}>
              <CoreRegistriesProvider>
                <ToastProvider>{children}</ToastProvider>
              </CoreRegistriesProvider>
            </QueryClientProvider>
          </I18nextProvider>
        </PortalProvider>
      </ViewportProvider>
    </SafeAreaProvider>
  );
}

async function renderOpenButton(props?: { projectId?: string | null }) {
  container = document.createElement("div");
  container.style.display = "flex";
  container.style.justifyContent = "flex-end";
  container.style.padding = "24px";
  document.body.appendChild(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient.setQueryData(["desktop-daemon-server-id"], { serverId: "local-host" });
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <TestProviders client={queryClient!}>
        <WorkspaceOpenInEditorButton
          serverId="local-host"
          cwd="/tmp/multi-repo"
          projectId={props?.projectId ?? "multi-repo"}
          hideLabels
        />
      </TestProviders>,
    );
  });
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(1280, 720);
  mockOpenTarget.mockReset().mockResolvedValue(undefined);
  previousDesktopBridge = window.paseoDesktop;
  window.paseoDesktop = {
    platform: "linux",
    editor: {
      listTargets: async () => DESKTOP_TARGETS,
      openTarget: (input) => mockOpenTarget(input),
    },
    invoke: async () => ({ serverId: "local-host", running: true }),
  };
  await AsyncStorage.clear();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  queryClient?.clear();
  queryClient = null;
  container?.remove();
  container = null;
  window.paseoDesktop = previousDesktopBridge;
  await AsyncStorage.clear();
});

describe("WorkspaceOpenInEditorButton multi-select", () => {
  it("pins multiple checked targets as separate buttons and launches each directly", async () => {
    await renderOpenButton();

    await expect
      .element(page.getByRole("button", { name: "Open workspace in VS Code" }))
      .toBeVisible();

    await page.getByTestId("workspace-open-in-editor-caret").click();
    await expect.element(page.getByTestId("workspace-open-in-editor-menu")).toBeVisible();

    // Selecting additional targets keeps the menu open so several can be toggled in one visit.
    await page.getByTestId("workspace-open-in-editor-item-rustrover").click();
    await expect.element(page.getByTestId("workspace-open-in-editor-menu")).toBeVisible();
    await page.getByTestId("workspace-open-in-editor-item-webstorm").click();
    await page.getByTestId("workspace-open-in-editor-item-file-manager").click();

    await expect
      .element(page.getByRole("button", { name: "Open workspace in VS Code" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open workspace in RustRover" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open workspace in WebStorm" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open workspace in Files" }))
      .toBeVisible();

    // Close the menu before clicking header buttons.
    await page.getByTestId("workspace-open-in-editor-menu-backdrop").click();
    await expect.element(page.getByTestId("workspace-open-in-editor-menu")).not.toBeInTheDocument();

    // Hovering a pinned icon button shows its target label in a tooltip.
    await page.getByRole("button", { name: "Open workspace in WebStorm" }).hover();
    await expect.element(page.getByText("Open workspace in WebStorm")).toBeVisible();

    await page.getByRole("button", { name: "Open workspace in RustRover" }).click();
    expect(mockOpenTarget).toHaveBeenLastCalledWith({
      editorId: "rustrover",
      workspacePath: "/tmp/multi-repo",
    });

    await page.getByRole("button", { name: "Open workspace in WebStorm" }).click();
    expect(mockOpenTarget).toHaveBeenLastCalledWith({
      editorId: "webstorm",
      workspacePath: "/tmp/multi-repo",
    });
  });

  it("removes buttons when unchecked and keeps the dropdown trigger reachable when none remain", async () => {
    await renderOpenButton();

    await expect
      .element(page.getByRole("button", { name: "Open workspace in VS Code" }))
      .toBeVisible();

    await page.getByTestId("workspace-open-in-editor-caret").click();
    await page.getByTestId("workspace-open-in-editor-item-vscode").click();

    await expect
      .element(page.getByRole("button", { name: "Open workspace in VS Code" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByTestId("workspace-open-in-editor-caret")).toBeVisible();

    // Close and reopen from the empty-state trigger to verify it stays usable.
    await page.getByTestId("workspace-open-in-editor-menu-backdrop").click();
    await expect.element(page.getByTestId("workspace-open-in-editor-menu")).not.toBeInTheDocument();
    await page.getByTestId("workspace-open-in-editor-caret").click();
    await expect.element(page.getByTestId("workspace-open-in-editor-menu")).toBeVisible();

    // Re-selecting a target from the empty state adds it back.
    await page.getByTestId("workspace-open-in-editor-item-webstorm").click();
    await expect
      .element(page.getByRole("button", { name: "Open workspace in WebStorm" }))
      .toBeVisible();
  });

  it("caps visible pinned buttons to one on compact layouts", async () => {
    await AsyncStorage.setItem(
      `@paseo:preferred-editors:${JSON.stringify(["local-host", "multi-repo"])}`,
      JSON.stringify(["rustrover", "webstorm", "file-manager"]),
    );
    await page.viewport(420, 720);
    await renderOpenButton();

    await expect
      .element(page.getByRole("button", { name: "Open workspace in RustRover" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open workspace in WebStorm" }))
      .not.toBeInTheDocument();
  });
});
