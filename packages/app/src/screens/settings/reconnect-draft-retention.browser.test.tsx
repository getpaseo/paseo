import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ProjectEditSheet } from "@/components/project-edit-sheet";
import { SettingsCard } from "@/components/settings";
import { ToastProvider } from "@/contexts/toast-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { AppendSystemPromptRow } from "./host-page";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function byTestId(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`Missing testID: ${testID}`);
  return found;
}

function setInputValue(element: HTMLElement, value: string) {
  const input =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector("input, textarea");
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
    throw new Error("Missing input element");
  }
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function inputValue(element: HTMLElement): string {
  const input =
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element
      : element.querySelector("input, textarea");
  if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
    throw new Error("Missing input element");
  }
  return input.value;
}

const PROJECT_SNAPSHOT = {
  projectName: "My Project",
  projectCustomName: null,
  hasCustomIcon: false,
  currentIconDataUri: null,
};

function createPromptStore(serverId: string, client: DaemonClient) {
  let snapshot: {
    serverId: string;
    client: DaemonClient | null;
    connectionStatus: "online" | "offline";
  } = { serverId, client, connectionStatus: "online" };
  const listeners = new Set<() => void>();
  const store = {
    subscribe: (_id: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getClient: () => snapshot.client,
    getSnapshot: () => snapshot,
  } as unknown as HostRuntimeStore;
  const transition = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return { store, transition };
}

describe("draft retention across disconnect and reconnect", () => {
  it("preserves an open AppendSystemPromptRow draft across disconnect, disables Save offline, and saves on reconnect", async () => {
    const serverId = "srv-prompt-draft";
    const patchDaemonConfig = vi.fn(async (patch: { appendSystemPrompt?: string }) => ({
      requestId: "patch-1",
      config: { appendSystemPrompt: patch.appendSystemPrompt ?? "" },
    }));
    const client = {
      patchDaemonConfig,
      getDaemonConfig: async () => ({
        requestId: "cfg-1",
        config: { appendSystemPrompt: "Initial prompt" },
      }),
    } as unknown as DaemonClient;
    const { store, transition } = createPromptStore(serverId, client);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    queryClient.setQueryData(daemonConfigQueryKey(serverId), {
      appendSystemPrompt: "Initial prompt",
    });
    useSessionStore.getState().initializeSession(serverId, null);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <HostRuntimeStoreProvider store={store}>
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <QueryClientProvider client={queryClient}>
              <I18nextProvider i18n={i18n}>
                <ToastProvider>
                  <SettingsCard>
                    <AppendSystemPromptRow serverId={serverId} />
                  </SettingsCard>
                </ToastProvider>
              </I18nextProvider>
            </QueryClientProvider>
          </ActionRegistryProvider>
        </HostRuntimeStoreProvider>,
      );
    });

    await act(async () => {
      byTestId("host-page-append-system-prompt-edit").click();
    });
    await act(async () => {
      setInputValue(byTestId("host-page-append-system-prompt-input"), "Unsaved prompt draft");
    });

    // Disconnect (ordinary status drop) -> sheet stays open, draft kept, Save disabled.
    await act(async () => {
      transition({ serverId, client, connectionStatus: "offline" });
    });
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft",
    );
    expect(byTestId("host-page-append-system-prompt-offline").textContent).toContain(
      "Host is not connected",
    );
    expect(byTestId("host-page-append-system-prompt-save").getAttribute("aria-disabled")).toBe(
      "true",
    );

    // Reconnect -> same draft still visible and Save succeeds.
    await act(async () => {
      transition({ serverId, client, connectionStatus: "online" });
    });
    expect(inputValue(byTestId("host-page-append-system-prompt-input"))).toBe(
      "Unsaved prompt draft",
    );
    await act(async () => {
      byTestId("host-page-append-system-prompt-save").click();
    });
    expect(patchDaemonConfig).toHaveBeenCalledWith({ appendSystemPrompt: "Unsaved prompt draft" });
    useSessionStore.getState().clearSession(serverId);
  });

  it("preserves an open ProjectEditSheet draft across offline status and null client swap, and saves on reconnect", async () => {
    const renameProject = vi.fn(async () => ({ requestId: "rename-1" }));
    const client = { renameProject } as unknown as DaemonClient;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    const onClose = vi.fn();

    const renderSheet = (nextClient: DaemonClient | null, isOffline: boolean) => {
      act(() => {
        root?.render(
          <ActionRegistryProvider actions={actions} scopes={scopes}>
            <QueryClientProvider client={queryClient}>
              <I18nextProvider i18n={i18n}>
                <ToastProvider>
                  <ProjectEditSheet
                    visible
                    onClose={onClose}
                    serverId="srv-1"
                    projectId="proj-1"
                    projectViewKey="srv-1:proj-1"
                    client={nextClient}
                    isOffline={isOffline}
                    supportsCustomIcon={false}
                    snapshot={PROJECT_SNAPSHOT}
                  />
                </ToastProvider>
              </I18nextProvider>
            </QueryClientProvider>
          </ActionRegistryProvider>,
        );
      });
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    renderSheet(client, false);

    await act(async () => {
      setInputValue(byTestId("project-edit-name"), "Renamed Draft");
    });

    // Disconnect with retained client: offline alert shown and Save disabled.
    renderSheet(client, true);
    expect(inputValue(byTestId("project-edit-name"))).toBe("Renamed Draft");
    expect(byTestId("project-edit-offline-alert").textContent).toContain("Host is not connected");
    expect(byTestId("project-edit-save").getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      byTestId("project-edit-save").click();
    });
    expect(renameProject).not.toHaveBeenCalled();

    // Connection switch publishes null client: sheet stays mounted with draft intact.
    renderSheet(null, true);
    expect(inputValue(byTestId("project-edit-name"))).toBe("Renamed Draft");
    expect(byTestId("project-edit-save").getAttribute("aria-disabled")).toBe("true");

    // Reconnect: same draft saves.
    renderSheet(client, false);
    expect(inputValue(byTestId("project-edit-name"))).toBe("Renamed Draft");
    await act(async () => {
      byTestId("project-edit-save").click();
    });
    expect(renameProject).toHaveBeenCalledWith("proj-1", "Renamed Draft");
  });
});
