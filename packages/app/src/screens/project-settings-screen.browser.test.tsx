import React, { act, useCallback, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { NavigationContainer } from "expo-router/react-navigation";
import { I18nextProvider } from "react-i18next";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { SettingsLeaveGuard } from "@/components/settings/unsaved-changes";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import type { HostProfile } from "@/types/host-connection";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-project-settings";
const PROJECT_ID = "prj-settings-1";
const REPO_ROOT = "/repo/paseo";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function makeHost(): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Local",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

const SEEDED_PROJECT = {
  projectId: PROJECT_ID,
  projectKey: PROJECT_ID,
  projectDisplayName: "paseo",
  projectCustomName: null,
  projectRootPath: REPO_ROOT,
  projectKind: "git" as const,
};

function createFakeClient(options?: {
  removeProjectImpl?: (projectId: string) => Promise<{ removedWorkspaceIds: string[] }>;
}): {
  client: DaemonClient;
  removeProject: ReturnType<typeof vi.fn>;
  renameProject: ReturnType<typeof vi.fn>;
} {
  const removeProject = vi.fn(
    options?.removeProjectImpl ?? (async () => ({ removedWorkspaceIds: [] })),
  );
  const renameProject = vi.fn(async () => ({ requestId: "rename-1" }));
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => null,
    supportsBackgroundWorkspaces: () => false,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    listLabels: async () => ({ labels: [] }),
    listProjects: async () => ({ projects: [SEEDED_PROJECT] }),
    listWorkspaces: async () => ({ workspaces: [] }),
    fetchWorkspaces: async () => ({ workspaces: [] }),
    fetchAgents: async () => ({ agents: [] }),
    readProjectConfig: vi.fn(async () => ({
      ok: true,
      requestId: "req-1",
      repoRoot: REPO_ROOT,
      config: {},
      revision: { mtimeMs: 1, size: 2 },
    })),
    writeProjectConfig: vi.fn(),
    renameProject,
    removeProject,
  } as unknown as DaemonClient;
  return { client, removeProject, renameProject };
}

function seedProjectSession(input: {
  client: DaemonClient;
  projectRemoveSupported?: boolean;
}): void {
  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    acceptProjectSnapshot: (serverId: string, project: typeof SEEDED_PROJECT) => void;
    controllers: Map<string, HostRuntimeController>;
  };
  act(() => {
    runtime.setHostsAndSync([makeHost()]);
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: Record<string, unknown>) => void;
    };
    controller?.updateSnapshot({
      connectionStatus: "online",
      client: input.client,
    });
    useSessionStore.getState().initializeSession(SERVER_ID, input.client, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.20.3",
      features: {
        projectRemove: input.projectRemoveSupported ?? true,
      },
    });
    runtime.acceptProjectSnapshot(SERVER_ID, SEEDED_PROJECT);
    seedSessionWorkspaces(SERVER_ID, new Map(), [SEEDED_PROJECT]);
  });
}

const Stack = createRealStack();

/** The page where the app has it: the screen in front of a stack, inside the Settings leave guard. */
function SettingsRoute({ children }: { children: ReactNode }) {
  const renderScreen = useCallback(
    () => <SettingsLeaveGuard>{children}</SettingsLeaveGuard>,
    [children],
  );
  return (
    <NavigationContainer>
      <Stack.Navigator>
        <Stack.Screen name="project">{renderScreen}</Stack.Screen>
      </Stack.Navigator>
    </NavigationContainer>
  );
}

function ViewportProviders({
  compact = true,
  children,
}: {
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <SafeAreaInsetsContext.Provider value={ZERO_INSETS}>
      <ViewportProvider>
        <CompactViewportContext.Provider value={compact}>
          <PortalProvider>{children}</PortalProvider>
        </CompactViewportContext.Provider>
      </ViewportProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

function Providers({
  queryClient,
  compact = true,
  children,
}: {
  queryClient: QueryClient;
  compact?: boolean;
  children: ReactNode;
}) {
  const [registries] = React.useState(() => {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    return { scopes, actions };
  });
  return (
    <ActionRegistryProvider actions={registries.actions} scopes={registries.scopes}>
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastProvider>
            <ViewportProviders compact={compact}>
              <SettingsRoute>{children}</SettingsRoute>
            </ViewportProviders>
          </ToastProvider>
        </I18nextProvider>
      </QueryClientProvider>
    </ActionRegistryProvider>
  );
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
  });
});

async function mountProjectSettings(options?: {
  removeProjectImpl?: (projectId: string) => Promise<{ removedWorkspaceIds: string[] }>;
  projectRemoveSupported?: boolean;
  compact?: boolean;
}) {
  const compact = options?.compact ?? true;
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  const { client, removeProject, renameProject } = createFakeClient({
    removeProjectImpl: options?.removeProjectImpl,
  });
  seedProjectSession({ client, projectRemoveSupported: options?.projectRemoveSupported });
  const onBackToProjects = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers queryClient={queryClient} compact={compact}>
        <ProjectSettingsScreen
          serverId={SERVER_ID}
          projectId={PROJECT_ID}
          onBackToProjects={onBackToProjects}
        />
      </Providers>,
    );
  });
  mounted.push({ root, container });
  await expect
    .poll(() => container.querySelector('[data-testid="project-settings-remove-button"]'))
    .not.toBeNull();
  const updateRuntimeSnapshot = (patch: Record<string, unknown>) => {
    const runtime = getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    };
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (next: Record<string, unknown>) => void;
    };
    act(() => {
      controller?.updateSnapshot(patch);
    });
  };
  return {
    container,
    client,
    removeProject,
    renameProject,
    updateRuntimeSnapshot,
    onBackToProjects,
    unmount: () => {
      act(() => root.unmount());
    },
    renderWithProject: (nextProjectId: string) => {
      act(() => {
        root.render(
          <Providers queryClient={queryClient}>
            <ProjectSettingsScreen
              serverId={SERVER_ID}
              projectId={nextProjectId}
              onBackToProjects={onBackToProjects}
            />
          </Providers>,
        );
      });
    },
  };
}

describe("ProjectSettingsScreen remove project", () => {
  it("asks for confirmation and leaves project intact when canceled", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { container, removeProject, onBackToProjects } = await mountProjectSettings();

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("Remove project?");
    expect(confirmSpy.mock.calls[0]?.[0]).not.toContain("from the sidebar");
    expect(removeProject).not.toHaveBeenCalled();
    expect(onBackToProjects).not.toHaveBeenCalled();
  });

  it("includes active workspace and running agent counts in the remove confirmation", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { container, removeProject } = await mountProjectSettings();
    const now = new Date("2026-12-10T00:00:00.000Z");

    act(() => {
      const workspace: WorkspaceDescriptor = {
        createdAt: null,
        lastUserMessageAt: null,
        id: "ws-settings-1",
        projectId: PROJECT_ID,
        projectDisplayName: "paseo",
        projectRootPath: REPO_ROOT,
        workspaceDirectory: `${REPO_ROOT}/ws-settings-1`,
        projectKind: "git",
        workspaceKind: "local_checkout",
        name: "main",
        status: "running",
        statusEnteredAt: null,
        archivingAt: null,
        diffStat: null,
        scripts: [],
      };
      const runningAgent: Agent = {
        serverId: SERVER_ID,
        id: "agent-settings-1",
        provider: "codex",
        status: "running",
        turn: { phase: "open", turnId: "t1", startedAt: now, cancellationRequestId: null },
        createdAt: now,
        updatedAt: now,
        lastUserMessageAt: null,
        lastActivityAt: now,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: null,
        cwd: workspace.workspaceDirectory,
        workspaceId: workspace.id,
        model: null,
        parentAgentId: null,
        labels: {},
      };
      seedSessionWorkspaces(SERVER_ID, new Map([[workspace.id, workspace]]), [SEEDED_PROJECT]);
      useSessionStore.getState().setAgents(SERVER_ID, new Map([[runningAgent.id, runningAgent]]));
    });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("1 workspace");
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("stop 1 running agent");
    expect(removeProject).not.toHaveBeenCalled();
  });

  it("removes the project and navigates back to projects when confirmed, without flashing NoProject", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let resolveRemove!: (value: { removedWorkspaceIds: string[] }) => void;
    const { container, removeProject, onBackToProjects } = await mountProjectSettings({
      removeProjectImpl: () =>
        new Promise((resolve) => {
          resolveRemove = resolve;
        }),
    });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(removeProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(onBackToProjects).not.toHaveBeenCalled();

    // Simulate host pushing project removal before RPC response resolves.
    act(() => {
      useSessionStore.getState().setProjects(SERVER_ID, []);
    });
    expect(container.textContent).not.toContain("This project isn't editable on this host.");

    await act(async () => {
      resolveRemove({ removedWorkspaceIds: [] });
    });

    await expect.poll(() => onBackToProjects.mock.calls.length).toBe(1);
  });

  it("shows an error toast and stays on Project Settings when the host does not support projectRemove", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container, removeProject, onBackToProjects } = await mountProjectSettings({
      projectRemoveSupported: false,
    });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(removeProject).not.toHaveBeenCalled();
    expect(onBackToProjects).not.toHaveBeenCalled();
    await expect
      .poll(() => document.body.textContent)
      .toContain("Update the host to remove projects.");
  });

  it("shows an error toast and stays on Project Settings when removal fails", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container, removeProject, onBackToProjects } = await mountProjectSettings({
      removeProjectImpl: async () => {
        throw new Error("Boom");
      },
    });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });

    expect(removeProject).toHaveBeenCalledWith(PROJECT_ID);
    expect(onBackToProjects).not.toHaveBeenCalled();
    await expect.poll(() => document.body.textContent).toContain("Boom");
  });

  it("skips navigation when the user leaves Project Settings before removal completes", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let resolveRemove!: (value: { removedWorkspaceIds: string[] }) => void;
    const { container, removeProject, onBackToProjects, unmount } = await mountProjectSettings({
      removeProjectImpl: () =>
        new Promise((resolve) => {
          resolveRemove = resolve;
        }),
    });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });
    expect(removeProject).toHaveBeenCalledWith(PROJECT_ID);

    unmount();
    await act(async () => {
      resolveRemove({ removedWorkspaceIds: [] });
    });

    expect(onBackToProjects).not.toHaveBeenCalled();
  });

  it("skips navigation when switching to another project before removal completes", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let resolveRemove!: (value: { removedWorkspaceIds: string[] }) => void;
    const { container, removeProject, onBackToProjects, renderWithProject } =
      await mountProjectSettings({
        removeProjectImpl: () =>
          new Promise((resolve) => {
            resolveRemove = resolve;
          }),
      });

    const removeButton = container.querySelector<HTMLElement>(
      '[data-testid="project-settings-remove-button"]',
    )!;
    await act(async () => {
      removeButton.click();
    });
    expect(removeProject).toHaveBeenCalledWith(PROJECT_ID);

    renderWithProject("prj-other");
    await act(async () => {
      resolveRemove({ removedWorkspaceIds: [] });
    });

    expect(onBackToProjects).not.toHaveBeenCalled();
  });

  it("keeps an open Edit Project draft across offline status and null client swap, and saves on reconnect", async () => {
    const { container, client, renameProject, updateRuntimeSnapshot } = await mountProjectSettings({
      compact: false,
    });

    const editButton = container.querySelector<HTMLElement>('[data-testid="project-edit-button"]');
    expect(editButton).not.toBeNull();
    await act(async () => {
      editButton?.click();
    });

    const getNameInput = () => {
      const el = document.querySelector<HTMLElement>('[data-testid="project-edit-name"]');
      const input =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el
          : el?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!input) throw new Error("Missing project-edit-name input");
      return input;
    };
    const setName = (value: string) => {
      const input = getNameInput();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const getSaveButton = () => {
      const button = document.querySelector<HTMLElement>('[data-testid="project-edit-save"]');
      if (!button) throw new Error("Missing project-edit-save button");
      return button;
    };

    await expect
      .poll(() => document.querySelector('[data-testid="project-edit-name"]'))
      .not.toBeNull();
    await act(async () => {
      setName("Renamed Draft");
    });

    // Disconnect with retained client: screen passes isOffline, alert shows, Save disabled.
    updateRuntimeSnapshot({ connectionStatus: "offline", client });
    expect(getNameInput().value).toBe("Renamed Draft");
    expect(
      document.querySelector('[data-testid="project-edit-offline-alert"]')?.textContent,
    ).toContain("Host is not connected");
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      getSaveButton().click();
    });
    expect(renameProject).not.toHaveBeenCalled();

    // Connection swap publishes null client: screen keeps ProjectEditSheet mounted with draft intact.
    updateRuntimeSnapshot({ connectionStatus: "offline", client: null });
    expect(getNameInput().value).toBe("Renamed Draft");
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");

    // Reconnect: same draft saves.
    updateRuntimeSnapshot({ connectionStatus: "online", client });
    expect(getNameInput().value).toBe("Renamed Draft");
    await act(async () => {
      getSaveButton().click();
    });
    expect(renameProject).toHaveBeenCalledWith(PROJECT_ID, "Renamed Draft");
  });
});
