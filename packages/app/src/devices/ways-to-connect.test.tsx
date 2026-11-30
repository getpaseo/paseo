// @vitest-environment jsdom

import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { WaysToConnect } from "./ways-to-connect";

const mockState = {
  connectionStatus: "online" as "online" | "offline" | "error" | "connecting",
  client: null as { getDaemonStatus: ReturnType<typeof vi.fn> } | null,
  daemonStatusRpc: true,
};

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => mockState.client,
  useHostRuntimeSnapshot: () => ({ connectionStatus: mockState.connectionStatus }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: (selector: (state: unknown) => unknown) =>
    selector({
      sessions: {
        "srv-1": {
          serverInfo: {
            features: {
              daemonStatusRpc: mockState.daemonStatusRpc,
            },
          },
        },
      },
    }),
}));

vi.mock("@/components/settings", () => ({
  SettingsSection: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="settings-section">{children}</div>
  ),
  SettingsCard: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="settings-card">{children}</div>
  ),
  SettingsDetailRow: ({
    label,
    summary,
    hint,
    hintStatus,
    testID,
  }: {
    label: string;
    summary?: string;
    hint?: string;
    hintStatus?: string;
    testID?: string;
  }) => (
    <div
      data-testid={testID}
      data-label={label}
      data-summary={summary ?? ""}
      data-hint={hint ?? ""}
      data-hint-status={hintStatus ?? ""}
    />
  ),
}));

vi.mock("./tailscale-row", () => ({
  TailscaleRow: () => <div data-testid="tailscale-row" />,
}));

vi.mock("./pair-device-modal", () => ({
  PairDeviceModal: () => null,
}));

vi.mock("./pair-device-section", () => ({
  CONNECTIVITY_DOCS_URL: "https://paseo.sh/docs/connectivity",
}));

describe("WaysToConnect", () => {
  beforeEach(() => {
    mockState.connectionStatus = "online";
    mockState.daemonStatusRpc = true;
    mockState.client = {
      getDaemonStatus: vi.fn().mockResolvedValue({
        requestId: "req-1",
        serverId: "srv-1",
        version: "0.18.2",
        pid: 123,
        nodePath: "/usr/bin/node",
        startedAt: null,
        listen: "127.0.0.1:6767",
        relay: {
          enabled: true,
          endpoint: "relay.paseo.sh:443",
          publicEndpoint: "relay.paseo.sh:443",
          useTls: true,
          publicUseTls: true,
          controlConnected: true,
          controlState: "connected",
          lastControlMessageAt: "2026-11-30T00:00:00.000Z",
          lastErrorCode: null,
        },
        providers: [],
        terminalCleanupUnconfirmed: [],
      }),
    };
  });

  it("clears live relay status when the host connection goes offline", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const renderWays = () => (
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          <WaysToConnect serverId="srv-1" />
        </QueryClientProvider>
      </I18nextProvider>
    );

    const { getByTestId, rerender } = render(renderWays());

    await waitFor(() => {
      expect(getByTestId("devices-relay").getAttribute("data-summary")).toBe("Connected");
    });

    mockState.connectionStatus = "offline";
    rerender(renderWays());

    await waitFor(() => {
      expect(getByTestId("devices-relay").getAttribute("data-summary")).toBe("");
      expect(getByTestId("devices-relay").getAttribute("data-hint")).toBe(
        "No setup, end-to-end encrypted, scan a QR code",
      );
      expect(queryClient.getQueryData(["daemon-device-status", "srv-1"])).toBeUndefined();
    });
  });
});
