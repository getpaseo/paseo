import React, { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { I18nextProvider } from "react-i18next";
import { SettingsCard } from "@/components/settings";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  DEFAULT_AGENT_TOOL_GROUPS,
  type AgentToolGroupId,
  type AgentToolGroupsState,
} from "./agent-tools-config";
import { AgentToolsRow, HostAgentToolsRow } from "./agent-tools-row";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function Harness({
  initialEnabled = true,
  initialGroups = DEFAULT_AGENT_TOOL_GROUPS,
  supportsGroupControls = true,
}: {
  initialEnabled?: boolean;
  initialGroups?: AgentToolGroupsState;
  supportsGroupControls?: boolean;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [groups, setGroups] = useState<AgentToolGroupsState>(initialGroups);

  const handleGroupChange = useCallback((group: AgentToolGroupId, next: boolean) => {
    setGroups((current) => ({ ...current, [group]: next }));
  }, []);

  return (
    <I18nextProvider i18n={i18n}>
      <SettingsCard>
        <AgentToolsRow
          enabled={enabled}
          groups={groups}
          supportsGroupControls={supportsGroupControls}
          onEnabledChange={setEnabled}
          onGroupChange={handleGroupChange}
        />
      </SettingsCard>
    </I18nextProvider>
  );
}

function mount(props?: React.ComponentProps<typeof Harness>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<Harness {...props} />);
  });
}

function byTestId(testID: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testID}"]`);
}

function expandButton(): HTMLElement {
  const row = byTestId("host-page-tools-row-toggle");
  const button = row?.querySelector('[role="button"]');
  if (!(button instanceof HTMLElement)) {
    throw new Error("Expected expand button in host-page-tools-row-toggle");
  }
  return button;
}

function createTransitioningStore(serverId: string, client: DaemonClient) {
  let status: "online" | "offline" = "online";
  let snapshot: { serverId: string; client: DaemonClient; connectionStatus: "online" | "offline" } =
    { serverId, client, connectionStatus: status };
  const listeners = new Set<() => void>();
  const store = {
    subscribe: (_id: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getClient: () => client,
    getSnapshot: () => snapshot,
  } as unknown as HostRuntimeStore;
  const setStatus = (next: "online" | "offline") => {
    status = next;
    snapshot = { serverId, client, connectionStatus: status };
    for (const listener of listeners) listener();
  };
  return { store, setStatus };
}

describe("AgentToolsRow collapsible behavior", () => {
  it("starts collapsed, expands to show all four groups, and preserves selections when toggled off and on", () => {
    mount({
      initialEnabled: true,
      initialGroups: {
        orchestration: true,
        schedules: false,
        changeRequests: true,
        browser: true,
      },
    });

    const masterSwitch = byTestId("host-page-tools-master-switch");
    expect(masterSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("host-page-tool-group-orchestration")).toBeNull();

    // Expand the row
    act(() => {
      expandButton().click();
    });

    expect(byTestId("host-page-tool-group-orchestration")).not.toBeNull();
    expect(byTestId("host-page-tool-group-schedules")).not.toBeNull();
    expect(byTestId("host-page-tool-group-changeRequests")).not.toBeNull();
    expect(byTestId("host-page-browser-tools-card")).not.toBeNull();
    expect(document.body.textContent).toContain("Tools added by plugins also follow Enable tools");
    expect(document.body.textContent).not.toContain("MCP");

    const browserSwitch = byTestId("host-page-browser-tools-switch")!;
    const schedulesSwitch = byTestId("host-page-tool-group-schedules-switch")!;
    expect(browserSwitch.getAttribute("aria-checked")).toBe("true");
    expect(schedulesSwitch.getAttribute("aria-checked")).toBe("false");
    expect(browserSwitch.getAttribute("aria-disabled")).not.toBe("true");

    // Turn master switch off: stays expanded, disables group switches, preserves selections
    act(() => {
      masterSwitch?.click();
    });

    expect(masterSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(browserSwitch.getAttribute("aria-disabled")).toBe("true");
    expect(browserSwitch.getAttribute("aria-checked")).toBe("true");
    expect(schedulesSwitch.getAttribute("aria-disabled")).toBe("true");
    expect(schedulesSwitch.getAttribute("aria-checked")).toBe("false");

    // Turn master switch back on: group switches become interactive again with saved state
    act(() => {
      masterSwitch?.click();
    });

    expect(masterSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(browserSwitch.getAttribute("aria-disabled")).not.toBe("true");
    expect(browserSwitch.getAttribute("aria-checked")).toBe("true");
  });

  it("shows only Browser and an update hint on older daemons without daemonToolsConfig", () => {
    mount({ supportsGroupControls: false });

    act(() => {
      expandButton().click();
    });

    expect(byTestId("host-page-browser-tools-card")).not.toBeNull();
    expect(byTestId("host-page-tool-group-orchestration")).toBeNull();
    expect(byTestId("host-page-tool-group-schedules")).toBeNull();
    expect(byTestId("host-page-tool-group-changeRequests")).toBeNull();
    expect(document.body.textContent).toContain(
      "Update this host to configure individual tool groups",
    );
  });

  it("keeps HostAgentToolsRow visible with disabled switches and offline hint across disconnect", () => {
    const serverId = "srv-tools-offline";
    const client = {
      getDaemonConfig: async () => ({
        requestId: "cfg-1",
        config: {
          mcp: { injectIntoAgents: true },
          browserTools: { enabled: true },
        },
      }),
    } as unknown as DaemonClient;
    const { store, setStatus } = createTransitioningStore(serverId, client);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(daemonConfigQueryKey(serverId), {
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: true },
    });
    useSessionStore.getState().initializeSession(serverId, null);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <HostRuntimeStoreProvider store={store}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <SettingsCard>
                <HostAgentToolsRow serverId={serverId} />
              </SettingsCard>
            </I18nextProvider>
          </QueryClientProvider>
        </HostRuntimeStoreProvider>,
      );
    });

    const requireMasterSwitch = () => {
      const node = byTestId("host-page-tools-master-switch");
      if (!node) throw new Error("Missing host-page-tools-master-switch");
      return node;
    };

    expect(requireMasterSwitch().getAttribute("aria-disabled")).not.toBe("true");
    act(() => setStatus("offline"));
    expect(requireMasterSwitch().getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent).toContain("Host is not connected");

    act(() => setStatus("online"));
    expect(requireMasterSwitch().getAttribute("aria-disabled")).not.toBe("true");
    useSessionStore.getState().clearSession(serverId);
  });
});
