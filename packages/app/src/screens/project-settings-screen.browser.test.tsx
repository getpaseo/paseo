import React, { act, useCallback, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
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
import { queryClient } from "@/data/query-client";
import { AddHostProvider } from "@/hosts/add-host";
import { i18n } from "@/i18n/i18next";
import { createRealStack } from "@/navigation/route-location/testing";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { createConnectedHostClient, createHostConnection } from "@/test/connected-host";
import { seedSessionWorkspaces } from "@/test/seed-session";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-project-settings";
const PROJECT_ID = "prj-settings-1";
const REPO_ROOT = "/repo/paseo";
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

const SEEDED_PROJECT = {
  projectId: PROJECT_ID,
  projectKey: PROJECT_ID,
  projectDisplayName: "paseo",
  projectCustomName: null,
  projectRootPath: REPO_ROOT,
  projectKind: "git" as const,
};

function createFakeClient(options?: {
  connection?: ReturnType<typeof createHostConnection>;
  projectRemoveSupported?: boolean;
  removeProjectImpl?: (projectId: string) => Promise<{ removedWorkspaceIds: string[] }>;
}): {
  connection: ReturnType<typeof createHostConnection>;
  client: DaemonClient;
  readProjectConfig: ReturnType<typeof vi.fn<DaemonClient["readProjectConfig"]>>;
  removeProject: ReturnType<typeof vi.fn<DaemonClient["removeProject"]>>;
  renameProject: ReturnType<typeof vi.fn<DaemonClient["renameProject"]>>;
  writeProjectConfig: ReturnType<typeof vi.fn<DaemonClient["writeProjectConfig"]>>;
} {
  const connection = options?.connection ?? createHostConnection();
  const removeProject = vi.fn<DaemonClient["removeProject"]>(
    options?.removeProjectImpl ?? (async () => ({ removedWorkspaceIds: [] })),
  );
  const renameProject = vi.fn<DaemonClient["renameProject"]>(async (_projectId, customName) => ({
    customName,
  }));
  const readProjectConfig = vi.fn<DaemonClient["readProjectConfig"]>(async () => ({
    ok: true,
    requestId: "req-1",
    repoRoot: REPO_ROOT,
    config: {},
    revision: { mtimeMs: 1, size: 2 },
  }));
  const writeProjectConfig = vi.fn<DaemonClient["writeProjectConfig"]>(async (input) => ({
    ok: true,
    requestId: "write-1",
    repoRoot: REPO_ROOT,
    config: input.config,
    revision: { mtimeMs: 2, size: 3 },
  }));
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    connection,
    features: {
      projectRemove: options?.projectRemoveSupported ?? true,
    },
    answers: {
      listProjects: async () => ({
        requestId: "projects",
        projects: [SEEDED_PROJECT],
        sync: { generation: "g", headSeq: 1, mode: "snapshot" as const, removals: [] },
      }),
      readProjectConfig,
      writeProjectConfig,
      renameProject,
      removeProject,
    },
  });
  return {
    connection,
    client,
    readProjectConfig,
    removeProject,
    renameProject,
    writeProjectConfig,
  };
}

async function seedProjectSession(input: {
  client: DaemonClient;
  projectRemoveSupported?: boolean;
}): Promise<void> {
  const runtime = getHostRuntimeStore();
  await runtime.upsertDirectConnection({
    serverId: SERVER_ID,
    endpoint: "127.0.0.1:1",
    existingClient: input.client,
  });
  await expect.poll(() => runtime.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
  act(() => {
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.23.0",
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

function Providers({ compact = true, children }: { compact?: boolean; children: ReactNode }) {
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
              <AddHostProvider>
                <SettingsRoute>{children}</SettingsRoute>
              </AddHostProvider>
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

afterEach(async () => {
  vi.restoreAllMocks();
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  await getHostRuntimeStore().removeHost(SERVER_ID);
  act(() => {
    useSessionStore.getState().clearSession(SERVER_ID);
  });
  queryClient.clear();
});

async function mountProjectSettings(options?: {
  removeProjectImpl?: (projectId: string) => Promise<{ removedWorkspaceIds: string[] }>;
  projectRemoveSupported?: boolean;
  compact?: boolean;
}) {
  const compact = options?.compact ?? true;
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  const {
    connection,
    client,
    readProjectConfig,
    removeProject,
    renameProject,
    writeProjectConfig,
  } = createFakeClient({
    removeProjectImpl: options?.removeProjectImpl,
    projectRemoveSupported: options?.projectRemoveSupported,
  });
  await seedProjectSession({ client, projectRemoveSupported: options?.projectRemoveSupported });
  const onBackToProjects = vi.fn();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers compact={compact}>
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
  return {
    container,
    connection,
    client,
    readProjectConfig,
    removeProject,
    renameProject,
    writeProjectConfig,
    onBackToProjects,
    unmount: () => {
      act(() => root.unmount());
    },
    renderWithProject: (nextProjectId: string) => {
      act(() => {
        root.render(
          <Providers compact={compact}>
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

  it("keeps ProjectConfigForm mounted and text inputs editable offline, disabling only Save and host actions until reconnect", async () => {
    const { container, connection, writeProjectConfig } = await mountProjectSettings({
      compact: false,
    });

    const getSetupInput = () => {
      const el = container.querySelector<HTMLElement>('[data-testid="worktree-setup-input"]');
      const input =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el
          : el?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!input) throw new Error("Missing worktree-setup-input");
      return input;
    };
    const setSetupText = (value: string) => {
      const input = getSetupInput();
      const proto =
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const getSaveButton = () => {
      const button = container.querySelector<HTMLElement>('[data-testid="save-button"]');
      if (!button) throw new Error("Missing save-button");
      return button;
    };

    await expect
      .poll(() => container.querySelector('[data-testid="worktree-setup-input"]'))
      .not.toBeNull();
    expect(getSaveButton().getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => {
      connection.disconnect();
    });

    // Form stays mounted (not flipped to NoProject), single top connection alert shows,
    // and host actions are disabled.
    await expect
      .poll(() => container.querySelector('[data-testid="host-connection-error"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="project-settings-offline-alert"]')).toBeNull();
    expect(container.textContent).not.toContain("This project isn't editable on this host.");
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="project-edit-button"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="project-settings-remove-button"]')
        ?.getAttribute("aria-disabled"),
    ).toBe("true");

    // Text inputs stay editable offline so the user can continue drafting.
    expect(getSetupInput().readOnly).toBe(false);
    expect(getSetupInput().disabled).toBe(false);
    await act(async () => {
      setSetupText("npm ci\nnpm run build");
    });
    expect(getSetupInput().value).toBe("npm ci\nnpm run build");

    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => getSaveButton().getAttribute("aria-disabled")).not.toBe("true");
    expect(getSetupInput().value).toBe("npm ci\nnpm run build");

    await act(async () => {
      getSaveButton().click();
    });
    await expect.poll(() => writeProjectConfig.mock.calls.length).toBe(1);
    expect(writeProjectConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        repoRoot: REPO_ROOT,
        config: expect.objectContaining({
          worktree: { setup: ["npm ci", "npm run build"] },
        }),
      }),
    );
  });

  it("keeps an open ProjectEditSheet draft across offline disconnect and null client swap, and saves on reconnect", async () => {
    const { container, connection, client, renameProject } = await mountProjectSettings({
      compact: false,
    });

    const editButton = container.querySelector<HTMLElement>('[data-testid="project-edit-button"]');
    if (!editButton) throw new Error("Missing project-edit-button");
    await act(async () => {
      editButton.click();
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

    // Disconnect with retained client: warning alert shows, Save disabled, draft intact.
    await act(async () => {
      connection.disconnect();
    });
    await expect
      .poll(() => document.querySelector('[data-testid="project-edit-offline-alert"]'))
      .not.toBeNull();
    expect(getNameInput().value).toBe("Renamed Draft");
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      getSaveButton().click();
    });
    expect(renameProject).not.toHaveBeenCalled();

    // Real null-client drop via hello rejection: ProjectEditSheet stays mounted with draft intact.
    const runtime = getHostRuntimeStore();
    Object.defineProperty(client, "helloRejection", {
      value: {
        code: "auth_required",
        reason: "Password required",
        retryable: false,
        accepts: ["password"],
      },
      configurable: true,
    });
    await act(async () => {
      connection.disconnect();
    });
    await expect.poll(() => runtime.getClient(SERVER_ID)).toBeNull();
    expect(getNameInput().value).toBe("Renamed Draft");
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");

    // Reconnect with a fresh client: same draft saves through the new client.
    const nextConnection = createHostConnection();
    const { client: replacementClient, renameProject: nextRenameProject } = createFakeClient({
      connection: nextConnection,
    });
    await act(async () => {
      await runtime.upsertDirectConnection({
        serverId: SERVER_ID,
        endpoint: "127.0.0.1:1",
        existingClient: replacementClient,
      });
    });
    await expect.poll(() => runtime.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
    await expect.poll(() => getSaveButton().getAttribute("aria-disabled")).not.toBe("true");
    expect(getNameInput().value).toBe("Renamed Draft");

    await act(async () => {
      getSaveButton().click();
    });
    await expect.poll(() => nextRenameProject.mock.calls.length).toBe(1);
    expect(nextRenameProject).toHaveBeenCalledWith(PROJECT_ID, "Renamed Draft");
  });

  it("shows only the connection alert and offline empty state when opening an uncached project offline", async () => {
    await page.viewport(1280, 800);
    const { connection, client, readProjectConfig } = createFakeClient();
    await seedProjectSession({ client });
    await act(async () => {
      connection.disconnect();
    });
    await expect
      .poll(() => getHostRuntimeStore().getSnapshot(SERVER_ID)?.connectionStatus)
      .not.toBe("online");

    const onBackToProjects = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <Providers compact={false}>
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
      .poll(() => container.querySelector('[data-testid="host-connection-error"]'))
      .not.toBeNull();
    expect(container.querySelector('[data-testid="project-settings-back-button"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="read-transport-callout"]')).toBeNull();
    expect(readProjectConfig).not.toHaveBeenCalled();
  });

  it("keeps offline edits across reconnect when the host config revision changes and detects staleness on Save", async () => {
    const { container, connection, readProjectConfig, writeProjectConfig } =
      await mountProjectSettings({ compact: false });

    const getSetupInput = () => {
      const el = container.querySelector<HTMLElement>('[data-testid="worktree-setup-input"]');
      const input =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el
          : el?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!input) throw new Error("Missing worktree-setup-input");
      return input;
    };
    const setSetupText = (value: string) => {
      const input = getSetupInput();
      const proto =
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const getSaveButton = () => {
      const button = container.querySelector<HTMLElement>('[data-testid="save-button"]');
      if (!button) throw new Error("Missing save-button");
      return button;
    };

    await expect
      .poll(() => container.querySelector('[data-testid="worktree-setup-input"]'))
      .not.toBeNull();

    // Disconnect and make a local edit offline.
    await act(async () => {
      connection.disconnect();
    });
    await expect.poll(() => getSaveButton().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      setSetupText("npm run offline-draft");
    });
    expect(getSetupInput().value).toBe("npm run offline-draft");

    // Host file changes on disk while disconnected -> reconnect returns a newer revision.
    const readsBeforeReconnect = readProjectConfig.mock.calls.length;
    readProjectConfig.mockImplementation(async () => ({
      ok: true,
      requestId: "req-2",
      repoRoot: REPO_ROOT,
      config: { worktree: { setup: ["echo remote-change"] } },
      revision: { mtimeMs: 2, size: 99 },
    }));
    writeProjectConfig.mockImplementation(async (input) => {
      if (input.expectedRevision?.mtimeMs !== 2) {
        return {
          ok: false,
          requestId: "write-stale",
          repoRoot: REPO_ROOT,
          error: {
            code: "stale_project_config",
            currentRevision: { mtimeMs: 2, size: 99 },
          },
        };
      }
      return {
        ok: true,
        requestId: "write-2",
        repoRoot: REPO_ROOT,
        config: input.config,
        revision: { mtimeMs: 3, size: 120 },
      };
    });

    await act(async () => {
      connection.reconnect();
    });
    await expect
      .poll(() => readProjectConfig.mock.calls.length)
      .toBeGreaterThan(readsBeforeReconnect);
    await expect.poll(() => getSaveButton().getAttribute("aria-disabled")).not.toBe("true");

    // Draft survives the newer revision without being overwritten.
    expect(getSetupInput().value).toBe("npm run offline-draft");

    // Save sends the original revision, so the daemon rejects it as stale instead of overwriting.
    await act(async () => {
      getSaveButton().click();
    });
    await expect.poll(() => writeProjectConfig.mock.calls.length).toBe(1);
    expect(writeProjectConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: { mtimeMs: 1, size: 2 },
      }),
    );
    await expect
      .poll(() => container.querySelector('[data-testid="stale-callout"]'))
      .not.toBeNull();
    expect(getSaveButton().getAttribute("aria-disabled")).toBe("true");
    expect(getSetupInput().value).toBe("npm run offline-draft");

    // Explicit Reload adopts the newer host revision and clears the stale callout.
    const reloadButton = container.querySelector<HTMLElement>(
      '[data-testid="stale-callout-action-0"]',
    );
    if (!reloadButton) throw new Error("Missing stale-callout reload button");
    await act(async () => {
      reloadButton.click();
    });
    await expect.poll(() => container.querySelector('[data-testid="stale-callout"]')).toBeNull();
    await expect.poll(() => getSetupInput().value).toBe("echo remote-change");
  });

  it("keeps a dirty offline draft mounted alongside invalid_project_config on reconnect and recovers when retried", async () => {
    const { container, connection, readProjectConfig, writeProjectConfig } =
      await mountProjectSettings({ compact: false });

    const getSetupInput = () => {
      const el = container.querySelector<HTMLElement>('[data-testid="worktree-setup-input"]');
      const input =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el
          : el?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!input) throw new Error("Missing worktree-setup-input");
      return input;
    };
    const setSetupText = (value: string) => {
      const input = getSetupInput();
      const proto =
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const getSaveButton = () => {
      const button = container.querySelector<HTMLElement>('[data-testid="save-button"]');
      if (!button) throw new Error("Missing save-button");
      return button;
    };

    await expect
      .poll(() => container.querySelector('[data-testid="worktree-setup-input"]'))
      .not.toBeNull();

    // Disconnect and make a local edit offline.
    await act(async () => {
      connection.disconnect();
    });
    await act(async () => {
      setSetupText("npm run keep-me");
    });
    expect(getSetupInput().value).toBe("npm run keep-me");

    // Reconnect returns invalid_project_config -> callout appears alongside the dirty form.
    readProjectConfig.mockImplementation(async () => ({
      ok: false,
      requestId: "req-invalid",
      repoRoot: REPO_ROOT,
      error: { code: "invalid_project_config" },
    }));
    await act(async () => {
      connection.reconnect();
    });
    await expect
      .poll(() => container.querySelector('[data-testid="invalid-callout"]'))
      .not.toBeNull();
    expect(getSetupInput().value).toBe("npm run keep-me");

    // File is fixed on the host and another reconnect read succeeds -> draft is still intact and saves.
    readProjectConfig.mockImplementation(async () => ({
      ok: true,
      requestId: "req-fixed",
      repoRoot: REPO_ROOT,
      config: {},
      revision: { mtimeMs: 1, size: 2 },
    }));
    await act(async () => {
      connection.disconnect();
    });
    await act(async () => {
      connection.reconnect();
    });
    await expect.poll(() => container.querySelector('[data-testid="invalid-callout"]')).toBeNull();
    expect(getSetupInput().value).toBe("npm run keep-me");

    await act(async () => {
      getSaveButton().click();
    });
    await expect.poll(() => writeProjectConfig.mock.calls.length).toBe(1);
    expect(writeProjectConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: { mtimeMs: 1, size: 2 },
        config: expect.objectContaining({ worktree: { setup: "npm run keep-me" } }),
      }),
    );
  });

  it("keeps edits and shows a retryable error when Reload fails with a transport error", async () => {
    const { container, readProjectConfig, writeProjectConfig } = await mountProjectSettings({
      compact: false,
    });

    const getSetupInput = () => {
      const el = container.querySelector<HTMLElement>('[data-testid="worktree-setup-input"]');
      const input =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el
          : el?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!input) throw new Error("Missing worktree-setup-input");
      return input;
    };
    const setSetupText = (value: string) => {
      const input = getSetupInput();
      const proto =
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const getSaveButton = () => {
      const button = container.querySelector<HTMLElement>('[data-testid="save-button"]');
      if (!button) throw new Error("Missing save-button");
      return button;
    };

    await expect
      .poll(() => container.querySelector('[data-testid="worktree-setup-input"]'))
      .not.toBeNull();
    await act(async () => {
      setSetupText("npm run local-draft");
    });

    // Save hits a stale revision.
    writeProjectConfig.mockImplementationOnce(async () => ({
      ok: false,
      requestId: "write-stale",
      repoRoot: REPO_ROOT,
      error: {
        code: "stale_project_config",
        currentRevision: { mtimeMs: 2, size: 99 },
      },
    }));
    await act(async () => {
      getSaveButton().click();
    });
    await expect
      .poll(() => container.querySelector('[data-testid="stale-callout"]'))
      .not.toBeNull();

    // Reload fails with a transport error -> draft is NOT wiped and retryable error callout shows.
    readProjectConfig.mockRejectedValueOnce(new Error("Connection timed out"));
    const reloadButton = container.querySelector<HTMLElement>(
      '[data-testid="stale-callout-action-0"]',
    );
    if (!reloadButton) throw new Error("Missing stale-callout reload button");
    await act(async () => {
      reloadButton.click();
    });
    await expect
      .poll(() => container.querySelector('[data-testid="read-transport-callout"]'))
      .not.toBeNull();
    expect(getSetupInput().value).toBe("npm run local-draft");
    expect(
      container.querySelector('[data-testid="read-transport-callout-action-0"]'),
    ).not.toBeNull();

    // Retrying Reload once transport recovers loads the fresh revision and clears the error.
    readProjectConfig.mockImplementationOnce(async () => ({
      ok: true,
      requestId: "req-recovered",
      repoRoot: REPO_ROOT,
      config: { worktree: { setup: ["echo fresh-from-host"] } },
      revision: { mtimeMs: 2, size: 99 },
    }));
    const retryReloadButton = container.querySelector<HTMLElement>(
      '[data-testid="read-transport-callout-action-0"]',
    );
    if (!retryReloadButton) throw new Error("Missing transport callout reload button");
    await act(async () => {
      retryReloadButton.click();
    });
    await expect
      .poll(() => container.querySelector('[data-testid="read-transport-callout"]'))
      .toBeNull();
    await expect.poll(() => getSetupInput().value).toBe("echo fresh-from-host");
  });
});
