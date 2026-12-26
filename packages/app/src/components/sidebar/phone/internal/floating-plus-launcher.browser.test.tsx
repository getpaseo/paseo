import AsyncStorage from "@react-native-async-storage/async-storage";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, waitFor } from "@testing-library/react";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { I18nextProvider } from "react-i18next";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import type { HostProfile } from "@/types/host-connection";
import { createSwitchDriver } from "@/test/workspace-switch";
import { workspaceRef } from "@/workspace/ref";
import { recordWorkspaceVisit } from "@/workspace-switcher/mru";
import { FloatingPlusLauncher } from "./floating-plus-launcher";

const REGISTRY_STORAGE_KEY = "@paseo:daemon-registry";
const E2E_STORAGE_KEY = "@paseo:e2e";
const GESTURE_ROOT_STYLE = { width: 390, height: 600 } as const;

function makeHostProfile(serverId: string, label: string, port: number): HostProfile {
  const endpoint = `127.0.0.1:${port}`;
  const connectionId = `direct:${endpoint}`;
  return {
    serverId,
    label,
    appearance: {
      ...defaultHostAppearance(),
      color: "blue",
      icon: "server",
      badgeDisplay: "name",
    },
    lifecycle: {},
    connections: [{ id: connectionId, type: "directTcp", endpoint }],
    preferredConnectionId: connectionId,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function makeProjectDescriptor(input: {
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
}): ProjectDescriptor {
  return {
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectCustomName: null,
    projectRootPath: input.projectRootPath,
    projectKind: "git",
  };
}

function makeWorkspaceDescriptor(input: {
  id: string;
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
  activityAt: Date;
}): WorkspaceDescriptor {
  return {
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: input.projectRootPath,
    workspaceDirectory: input.projectRootPath,
    projectKind: "git",
    workspaceKind: "checkout",
    name: input.id,
    status: "done",
    statusEnteredAt: input.activityAt,
    createdAt: input.activityAt,
    lastUserMessageAt: input.activityAt,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

beforeAll(async () => {
  await AsyncStorage.setItem(E2E_STORAGE_KEY, "1");
  await AsyncStorage.setItem(
    REGISTRY_STORAGE_KEY,
    JSON.stringify([
      makeHostProfile("srv-dev", "dev-new", 6891),
      makeHostProfile("srv-mac", "mac", 6892),
    ]),
  );
  await getHostRuntimeStore().boot();
});

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSessionStore.setState({ sessions: {} });
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSessionStore.setState({ sessions: {} });
});

afterAll(async () => {
  await AsyncStorage.removeItem(E2E_STORAGE_KEY);
  await AsyncStorage.removeItem(REGISTRY_STORAGE_KEY);
  const store = getHostRuntimeStore();
  for (const host of Array.from(store.getHosts())) {
    await store.removeHost(host.serverId);
  }
});

function mountLauncher(props?: {
  wrapper?: React.ComponentType<React.PropsWithChildren>;
  onTapNewWorkspace?: () => void;
  onBeforeNavigate?: () => void;
}) {
  const Wrapper = props?.wrapper ?? React.Fragment;
  const onTapNewWorkspace = props?.onTapNewWorkspace ?? vi.fn();
  const onBeforeNavigate = props?.onBeforeNavigate ?? vi.fn();
  const container = document.createElement("div");
  container.style.cssText = "position:relative;width:390px;height:600px";
  document.body.appendChild(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const root = createRoot(container);
  act(() =>
    root.render(
      <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
        <I18nextProvider i18n={i18n}>
          <QueryClientProvider client={queryClient}>
            <CoreRegistriesProvider>
              <Wrapper>
                <FloatingPlusLauncher
                  bottomSafeArea={0}
                  accessibilityLabel="New workspace"
                  onTapNewWorkspace={onTapNewWorkspace}
                  onBeforeNavigate={onBeforeNavigate}
                />
              </Wrapper>
            </CoreRegistriesProvider>
          </QueryClientProvider>
        </I18nextProvider>
      </GestureHandlerRootView>,
    ),
  );
  mounted.push({ root, container });
  return { container, onTapNewWorkspace, onBeforeNavigate };
}

describe("FloatingPlusLauncher", () => {
  it("renders + without pills when 0 eligible combos exist and fires short tap immediately", async () => {
    const { container, onTapNewWorkspace } = mountLauncher();

    const plusButton = container.querySelector('[data-testid="sidebar-global-new-workspace"]');
    expect(plusButton).toBeInstanceOf(HTMLElement);
    expect(container.querySelector('[data-testid="floating-pill-stack"]')).toBeNull();

    const rect = plusButton!.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    fireEvent.pointerDown(plusButton!, {
      pointerId: 1,
      pointerType: "touch",
      clientX: x,
      clientY: y,
      button: 0,
      isPrimary: true,
    });
    fireEvent.pointerUp(plusButton!, {
      pointerId: 1,
      pointerType: "touch",
      clientX: x,
      clientY: y,
      button: 0,
      isPrimary: true,
    });

    await waitFor(() => {
      expect(onTapNewWorkspace).toHaveBeenCalledTimes(1);
    });

    // Keyboard activation (Enter and Space) and assistive synthetic clicks also work on web.
    expect(plusButton!.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(plusButton!, { key: "Enter" });
    fireEvent.keyDown(plusButton!, { key: " " });
    fireEvent.click(plusButton!, { detail: 0 });
    expect(onTapNewWorkspace).toHaveBeenCalledTimes(4);
  });

  it("keeps recent project pills idle until reveal, then replaces the oldest project", async () => {
    const serverId = "srv-dev";
    const session = useSessionStore.getState();
    session.initializeSession(serverId, null, 0);
    const projects = ["alpha", "beta", "gamma", "delta"].map((name) =>
      makeProjectDescriptor({
        projectId: name,
        projectDisplayName: name,
        projectRootPath: "/dev/" + name,
      }),
    );
    session.setProjects(serverId, projects);
    session.setWorkspaces(
      serverId,
      new Map(
        projects.map((project) => [
          project.projectId,
          makeWorkspaceDescriptor({ ...project, id: project.projectId, activityAt: new Date(0) }),
        ]),
      ),
    );
    // The launcher sorts its three most recent projects alphabetically.
    for (const workspaceId of ["delta", "gamma", "beta"]) {
      recordWorkspaceVisit({ serverId, workspaceId });
    }
    const driver = createSwitchDriver(workspaceRef(serverId, "alpha"));
    const countCommit = vi.fn();
    const { container } = mountLauncher({
      wrapper: ({ children }) => (
        <driver.Provider>
          <React.Profiler id="launcher" onRender={countCommit}>
            {children}
          </React.Profiler>
        </driver.Provider>
      ),
    });
    const pills = () =>
      Array.from(container.querySelectorAll('[data-testid^="floating-pill-srv-"]'), (pill) =>
        pill.getAttribute("data-testid"),
      );
    const before = [
      "floating-pill-srv-dev:beta",
      "floating-pill-srv-dev:delta",
      "floating-pill-srv-dev:gamma",
    ];
    expect(pills()).toEqual(before);
    await driver.begin();
    countCommit.mockClear();
    act(() => recordWorkspaceVisit({ serverId, workspaceId: "alpha" }));
    expect(countCommit).not.toHaveBeenCalled();
    expect(pills()).toEqual(before);
    await driver.reveal();
    expect(pills()).toEqual([
      "floating-pill-srv-dev:alpha",
      "floating-pill-srv-dev:beta",
      "floating-pill-srv-dev:gamma",
    ]);
  });

  it("pre-mounts up to 3 alphabetically sorted pills with single-letter icons and multi-host badges even when all 3 live on one host", () => {
    const now = new Date("2026-12-10T10:00:00.000Z");
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession("srv-dev", null, 0);
    sessionStore.initializeSession("srv-mac", null, 0);

    sessionStore.setProjects("srv-dev", [
      makeProjectDescriptor({
        projectId: "p-paseo",
        projectDisplayName: "paseo",
        projectRootPath: "/dev/paseo",
      }),
      makeProjectDescriptor({
        projectId: "p-game",
        projectDisplayName: "game",
        projectRootPath: "/dev/game",
      }),
      makeProjectDescriptor({
        projectId: "p-leads",
        projectDisplayName: "leads",
        projectRootPath: "/dev/leads",
      }),
    ]);
    sessionStore.setWorkspaces(
      "srv-dev",
      new Map([
        [
          "ws-paseo",
          makeWorkspaceDescriptor({
            id: "ws-paseo",
            projectId: "p-paseo",
            projectDisplayName: "paseo",
            projectRootPath: "/dev/paseo",
            activityAt: now,
          }),
        ],
        [
          "ws-game",
          makeWorkspaceDescriptor({
            id: "ws-game",
            projectId: "p-game",
            projectDisplayName: "game",
            projectRootPath: "/dev/game",
            activityAt: now,
          }),
        ],
        [
          "ws-leads",
          makeWorkspaceDescriptor({
            id: "ws-leads",
            projectId: "p-leads",
            projectDisplayName: "leads",
            projectRootPath: "/dev/leads",
            activityAt: now,
          }),
        ],
      ]),
    );
    sessionStore.setProjects("srv-mac", [
      makeProjectDescriptor({
        projectId: "p-mac-other",
        projectDisplayName: "other",
        projectRootPath: "/mac/other",
      }),
    ]);

    recordWorkspaceVisit({ serverId: "srv-dev", workspaceId: "ws-paseo" });
    recordWorkspaceVisit({ serverId: "srv-dev", workspaceId: "ws-leads" });
    recordWorkspaceVisit({ serverId: "srv-dev", workspaceId: "ws-game" });

    const { container } = mountLauncher();

    const stack = container.querySelector('[data-testid="floating-pill-stack"]');
    expect(stack).toBeInstanceOf(HTMLElement);

    const pills = Array.from(container.querySelectorAll('[data-testid^="floating-pill-srv-"]'));
    expect(pills.map((pill) => pill.getAttribute("data-testid"))).toEqual([
      "floating-pill-srv-dev:p-game",
      "floating-pill-srv-dev:p-leads",
      "floating-pill-srv-dev:p-paseo",
    ]);

    const iconTexts = ["srv-dev:p-game", "srv-dev:p-leads", "srv-dev:p-paseo"].map((key) => {
      const iconNode = container.querySelector(`[data-testid="floating-pill-icon-${key}"]`);
      return iconNode?.textContent?.trim();
    });
    expect(iconTexts).toEqual(["G", "L", "P"]);

    const hostBadges = container.querySelectorAll('[data-testid="host-badge-srv-dev"]');
    expect(hostBadges).toHaveLength(3);
    for (const badge of Array.from(hostBadges)) {
      expect(badge.textContent).toContain("dev-new");
    }
  });

  it("omits host badges when all projects live on a single host and renders only real combos", () => {
    const now = new Date("2026-12-10T10:00:00.000Z");
    const sessionStore = useSessionStore.getState();
    sessionStore.initializeSession("srv-dev", null, 0);

    sessionStore.setProjects("srv-dev", [
      makeProjectDescriptor({
        projectId: "p-paseo",
        projectDisplayName: "paseo",
        projectRootPath: "/dev/paseo",
      }),
      makeProjectDescriptor({
        projectId: "p-leads",
        projectDisplayName: "leads",
        projectRootPath: "/dev/leads",
      }),
    ]);
    sessionStore.setWorkspaces(
      "srv-dev",
      new Map([
        [
          "ws-paseo",
          makeWorkspaceDescriptor({
            id: "ws-paseo",
            projectId: "p-paseo",
            projectDisplayName: "paseo",
            projectRootPath: "/dev/paseo",
            activityAt: now,
          }),
        ],
      ]),
    );

    const { container } = mountLauncher();

    const pills = Array.from(container.querySelectorAll('[data-testid^="floating-pill-srv-"]'));
    expect(pills.map((pill) => pill.getAttribute("data-testid"))).toEqual([
      "floating-pill-srv-dev:p-leads",
      "floating-pill-srv-dev:p-paseo",
    ]);
    expect(container.querySelectorAll('[data-testid^="host-badge-"]')).toHaveLength(0);
  });
});
