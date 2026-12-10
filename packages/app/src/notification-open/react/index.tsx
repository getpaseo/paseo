import { useEffect } from "react";
import { router, usePathname, useRootNavigationState, type Href } from "expo-router";
import { openPluginNotification } from "@/plugins/notification-open";
import { pluginRegistry } from "@/plugins/registry";
import { getHostRuntimeStore, useHostRegistryStatus } from "@/runtime/host-runtime";
import {
  navigateToWorkspace,
  useIsLastWorkspaceSelectionHydrated,
} from "@/stores/navigation-active-workspace-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { createNotificationOpenRouter, type NotificationOpenTarget } from "../model";
import { createNotificationOpenSource } from "../source";

let ready = false;
const waiters = new Set<() => void>();
let hostRegistryReady = false;
const hostRegistryWaiters = new Set<() => void>();

function whenHostRegistryReady(): Promise<void> {
  return hostRegistryReady
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        hostRegistryWaiters.add(resolve);
      });
}

async function prepareNotificationTarget(target: NotificationOpenTarget): Promise<void> {
  await whenHostRegistryReady();
  const store = getHostRuntimeStore();
  store.ensureConnected(target.serverId, { verify: true });
  if (target.kind === "agent") {
    void store.prepareAgentTimeline(target.serverId, target.agentId).catch(() => undefined);
    await store.prepareAgentRoute(target.serverId, target.agentId).catch(() => undefined);
    return;
  }
  if (target.kind === "terminal") {
    await store.prepareWorkspaceRoute(target.serverId, target.workspaceId).catch(() => undefined);
    return;
  }
  if (target.kind === "plugin") {
    if (target.open?.type === "agent") {
      void store.prepareAgentTimeline(target.serverId, target.open.agentId).catch(() => undefined);
      await store.prepareAgentRoute(target.serverId, target.open.agentId).catch(() => undefined);
    } else if (target.open?.type === "workspace") {
      await store
        .prepareWorkspaceRoute(target.serverId, target.open.workspaceId)
        .catch(() => undefined);
    }
  }
}

function navigateFromNotification(route: string): void {
  if (!route.startsWith("/settings")) {
    if (router.canDismiss()) {
      router.dismissAll();
    }
    router.replace(route as Href);
    return;
  }
  router.navigate(route as Href);
}

const notificationRouter = createNotificationOpenRouter({
  source: createNotificationOpenSource(),
  openAgent: (target) => navigateToAgent({ ...target, pin: true }),
  openTerminal: ({ serverId, workspaceId, terminalId }) =>
    navigateToWorkspace({
      serverId,
      workspaceId,
      target: { kind: "terminal", terminalId },
    }),
  openPlugin: (target) =>
    openPluginNotification(target, {
      registry: pluginRegistry,
      openAgent: (agentTarget) => navigateToAgent({ ...agentTarget, pin: true }),
      openWorkspace: (workspaceTarget) => navigateToWorkspace(workspaceTarget),
      openRoute: navigateFromNotification,
      isHostRegistered: (targetServerId) =>
        getHostRuntimeStore()
          .getHosts()
          .some((host) => host.serverId === targetServerId),
      focusHost: (targetServerId) => useSidebarViewStore.getState().focusHost(targetServerId),
    }),
  openRoute: (route) => router.navigate(route as Href),
  prepareTarget: prepareNotificationTarget,
  whenReadyToNavigate: () =>
    ready
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          waiters.add(resolve);
        }),
});

export function NotificationOpenRouter({ startupBlocked }: { startupBlocked: boolean }) {
  const root = useRootNavigationState();
  const pathname = usePathname();
  const registryStatus = useHostRegistryStatus();
  const selectionHydrated = useIsLastWorkspaceSelectionHydrated();
  // Index routes redirect during startup. Let their final leaf commit before dispatching a tap.
  const atStartupIndex = pathname === "/" || /^\/h\/[^/]+\/?$/.test(pathname);
  const canNavigate = Boolean(
    root?.key &&
    registryStatus === "ready" &&
    selectionHydrated &&
    !startupBlocked &&
    !atStartupIndex,
  );
  const isHostRegistryReady = registryStatus === "ready";
  useEffect(() => {
    hostRegistryReady = isHostRegistryReady;
    if (hostRegistryReady) {
      for (const resolve of hostRegistryWaiters) resolve();
      hostRegistryWaiters.clear();
    }
    return () => {
      hostRegistryReady = false;
    };
  }, [isHostRegistryReady]);
  useEffect(() => {
    ready = canNavigate;
    if (ready) {
      for (const resolve of waiters) resolve();
      waiters.clear();
    }
    return () => {
      ready = false;
    };
  }, [canNavigate]);
  useEffect(() => notificationRouter.start(), []);
  return null;
}
