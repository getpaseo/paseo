import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { BackHandler, Keyboard, StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { runOnUISync } from "react-native-worklets";
import { useNavigationContainerRef } from "expo-router";
import { StyleSheet } from "react-native-unistyles";
import { LoadingState } from "@/components/ui/loading-state";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import {
  navigateToWorkspace,
  registerBeforeNavigateToWorkspaceListener,
  type ActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspaceExists } from "@/stores/session-store-hooks/selectors";
import {
  collectAllTabs,
  selectExplorerSidebarPaneId,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { createWorkspaceAgentVisibilitySelector } from "@/workspace-tabs/agent-visibility";
import { selectVisibleAgentIds } from "@/screens/workspace/visible-agent-ids";
import type { WorkspaceRef } from "@/workspace/ref";
import { SettledPanelContext } from "./settled-panel";
import { subscribeMobilePanelSelection } from "./selection";
import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  type FirstContent,
  type SwitchDestination,
  type SwitchPresentation,
  type WorkspaceSwitchCommand,
  type WorkspaceSwitchController,
  type WorkspaceSwitchUsableView,
  type WorkspaceSwitchWait,
} from "./workspace-switch";

export type { FirstContent, SwitchDestination, WorkspaceSwitchCommand };

function prepareHistory(destination: ActiveWorkspaceSelection) {
  const sessions = useSessionStore.getState();
  const sync = sessions.sessions[destination.serverId]?.viewedTimelineSync;
  const key = buildWorkspaceTabPersistenceKey(destination);
  const state = useWorkspaceLayoutStore.getState();
  const layout = key ? state.layoutByWorkspace[key] : null;
  const ids =
    layout && key
      ? selectVisibleAgentIds({
          layout,
          tabs: collectAllTabs(layout.root),
          routeFocused: true,
          focusedPaneOnly: true,
          explorerPaneId: selectExplorerSidebarPaneId(state, key),
          explorerVisible: false,
        })
      : Array.from(
          createWorkspaceAgentVisibilitySelector(destination)(sessions).autoOpenAgentIds,
        ).slice(0, 1);
  // Share the replica's in-flight read with the destination until its own visibility takes over.
  const owner = "mobile-switch:" + key;
  sync?.replaceVisibleAgentIds(owner, ids);
  return () => sync?.replaceVisibleAgentIds(owner, []);
}

function writeSwitchPresentation(
  maskVisible: SharedValue<boolean>,
  indicatorVisible: SharedValue<boolean>,
  next: SwitchPresentation,
): void {
  if (isWeb) {
    maskVisible.value = next.mask;
    indicatorVisible.value = next.indicator;
    return;
  }
  runOnUISync(
    (nextMask: boolean, nextIndicator: boolean) => {
      "worklet";
      maskVisible.value = nextMask;
      indicatorVisible.value = nextIndicator;
    },
    next.mask,
    next.indicator,
  );
}

interface SwitchControllerRuntime {
  controller: WorkspaceSwitchController;
  maskVisible: SharedValue<boolean>;
  indicatorVisible: SharedValue<boolean>;
}

function createRuntime(
  maskVisible: SharedValue<boolean>,
  indicatorVisible: SharedValue<boolean>,
  overrides?: {
    prepare?: (destination: ActiveWorkspaceSelection) => () => void;
    exists?: (destination: ActiveWorkspaceSelection) => boolean;
    navigate?: (destination: ActiveWorkspaceSelection) => void;
  },
): SwitchControllerRuntime {
  const controller = createWorkspaceSwitch({
    present(next) {
      writeSwitchPresentation(maskVisible, indicatorVisible, next);
    },
    prepare: overrides?.prepare ?? prepareHistory,
    exists:
      overrides?.exists ??
      (({ serverId, workspaceId }) =>
        selectWorkspaceExists(useSessionStore.getState(), serverId, workspaceId)),
    navigate:
      overrides?.navigate ??
      (({ serverId, workspaceId }) => navigateToWorkspace({ serverId, workspaceId })),
  });
  return { controller, maskVisible, indicatorVisible };
}

const SwitchContext = createContext<SwitchControllerRuntime | null>(null);
const SwitchDestinationContext = createContext<SwitchDestination | null>(null);
const noopUnsubscribe = () => {};

/**
 * Provides the single persistent center-viewport switch controller and UI-thread visibility
 * channels for this window.
 */
export function WorkspaceSwitchProvider({
  children,
  overrides,
  bindNavigation = true,
}: {
  children: ReactNode;
  overrides?: {
    prepare?: (destination: ActiveWorkspaceSelection) => () => void;
    exists?: (destination: ActiveWorkspaceSelection) => boolean;
    navigate?: (destination: ActiveWorkspaceSelection) => void;
  };
  /** Set false in isolated harnesses that mount outside a NavigationContainer. */
  bindNavigation?: boolean;
}) {
  const maskVisible = useSharedValue(false);
  const indicatorVisible = useSharedValue(false);
  const [runtime] = useState(() => createRuntime(maskVisible, indicatorVisible, overrides));
  const { controller } = runtime;
  const settled = useContext(SettledPanelContext);

  useLayoutEffect(() => {
    const stopSelection = subscribeMobilePanelSelection(controller.select);
    const stopSettlement = settled.subscribe(controller.settle);
    const stopExternalNavigate = registerBeforeNavigateToWorkspaceListener(
      controller.beforeExternalNavigation,
    );
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!controller.isCovering()) return false;
      controller.cancel();
      return true;
    });
    return () => {
      stopSelection();
      stopSettlement();
      stopExternalNavigate();
      back.remove();
      controller.cancel();
    };
  }, [controller, settled]);

  return (
    <SwitchContext value={runtime}>
      {bindNavigation ? <WorkspaceSwitchNavigationBindings controller={controller} /> : null}
      {children}
    </SwitchContext>
  );
}

function WorkspaceSwitchNavigationBindings({
  controller,
}: {
  controller: WorkspaceSwitchController;
}) {
  const navigation = useNavigationContainerRef();
  useLayoutEffect(() => {
    const stopAction = navigation.addListener("__unsafe_action__", ({ data }) =>
      controller.routeAction(data.noop),
    );
    const stopRoute = navigation.addListener("state", () => {
      const current = controller.getSnapshot();
      if (!current) return;
      const focused = getFocusedWorkspaceSelection();
      if (
        focused?.serverId !== current.destination.serverId ||
        focused?.workspaceId !== current.destination.workspaceId
      ) {
        controller.cancel();
      }
    });
    return () => {
      stopAction();
      stopRoute();
    };
  }, [controller, navigation]);
  return null;
}

/**
 * Stable sidebar command adapter. Encapsulates compact-native switch eligibility, same-workspace
 * and missing-descriptor handling, and direct navigation fallback so callers never branch on mode
 * or import the route executor.
 */
export function useWorkspaceSwitchCommand(): WorkspaceSwitchCommand {
  const runtime = useContext(SwitchContext);
  const settled = useContext(SettledPanelContext);
  const isCompact = useIsCompactFormFactor();
  const stateRef = useRef({ runtime, settled, isCompact });
  stateRef.current = { runtime, settled, isCompact };

  const [command] = useState<WorkspaceSwitchCommand>(() =>
    createWorkspaceSwitchCommand({
      isCompactNative: () => isNative && stateRef.current.isCompact,
      getController: () => stateRef.current.runtime?.controller ?? null,
      getFocusedWorkspace: getFocusedWorkspaceSelection,
      getSettledPanel: () => stateRef.current.settled.getState(),
      dismissKeyboard: () => Keyboard.dismiss(),
      closeWorkspaceSidebar: () => {
        usePanelStore.getState().closeWorkspaceSidebar();
        return usePanelStore.getState().mobilePanel.revision;
      },
      workspaceExists: ({ serverId, workspaceId }) =>
        selectWorkspaceExists(useSessionStore.getState(), serverId, workspaceId),
      navigateToWorkspace: ({ serverId, workspaceId }) => {
        navigateToWorkspace({ serverId, workspaceId });
      },
    }),
  );
  return command;
}

/**
 * Exposes the active switch controller for tests that assert switch state directly through the
 * provider tree without reaching into module globals.
 */
export function useWorkspaceSwitchControllerForTest(): WorkspaceSwitchController | null {
  return useContext(SwitchContext)?.controller ?? null;
}

/**
 * Returns a stable callback that relinquishes an active workspace switch cover for `workspace`
 * when the user acts directly inside it. Never subscribes to switch state.
 */
export function useRelinquishWorkspaceSwitch(): (workspace: WorkspaceRef) => void {
  const runtime = useContext(SwitchContext);
  const controllerRef = useRef(runtime?.controller ?? null);
  controllerRef.current = runtime?.controller ?? null;
  return useCallback((workspace: WorkspaceRef) => {
    controllerRef.current
      ?.getOpeningDestination(workspace.serverId, workspace.workspaceId)
      ?.relinquish();
  }, []);
}

/**
 * Returns a stable reader for whether any compact native workspace switch is active (closing or
 * opening). Never subscribes the caller to switch state.
 */
export function useGetIsWorkspaceSwitchActive(): () => boolean {
  const controller = useContext(SwitchContext)?.controller ?? null;
  return useCallback(() => (controller ? controller.getSnapshot() !== null : false), [controller]);
}

/**
 * Returns a stable subscriber notified whenever compact native workspace switch activity flips
 * between idle and active (covers both closing and opening).
 */
export function useSubscribeToWorkspaceSwitchActivity(): (listener: () => void) => () => void {
  const controller = useContext(SwitchContext)?.controller ?? null;
  return useCallback(
    (listener: () => void) =>
      controller ? controller.subscribeActivity(listener) : noopUnsubscribe,
    [controller],
  );
}

/** True while a compact native workspace switch is in flight (closing or opening). */
export function useIsWorkspaceSwitchActive(): boolean {
  const subscribe = useSubscribeToWorkspaceSwitchActivity();
  const getSnapshot = useGetIsWorkspaceSwitchActive();
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Reads the active opening attempt for the matching focused workspace destination only.
 * Returns null for outgoing workspaces and while closing, so beginning a switch never rerenders
 * the outgoing workspace or navigator during the drawer slide.
 */
export function useWorkspaceSwitchDestination(
  serverId: string,
  workspaceId: string,
  isRouteFocused: boolean,
): SwitchDestination | null {
  const runtime = useContext(SwitchContext);
  const controller = runtime?.controller ?? null;
  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : noopUnsubscribe),
    [controller],
  );
  const getSnapshot = useCallback(
    () =>
      controller && isRouteFocused ? controller.getOpeningDestination(serverId, workspaceId) : null,
    [controller, isRouteFocused, serverId, workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Narrows a workspace's `SwitchDestination` to one active branch/tab incarnation so callbacks
 * captured by an older tab or target cannot report after a newer branch takes ownership.
 */
export function useScopedSwitchDestination(
  parent: SwitchDestination | null,
  scopeKey: string | null,
): SwitchDestination | null {
  const activeScopeRef = useRef<{ parent: SwitchDestination | null; scopeKey: string | null }>({
    parent,
    scopeKey,
  });
  activeScopeRef.current = { parent, scopeKey };

  return useMemo<SwitchDestination | null>(() => {
    if (!parent || !scopeKey) return null;
    const isCurrent = () =>
      activeScopeRef.current.parent === parent && activeScopeRef.current.scopeKey === scopeKey;
    return {
      id: parent.id,
      laidOut() {
        if (!isCurrent()) return;
        parent.laidOut();
      },
      present(content: FirstContent) {
        if (!isCurrent()) return;
        parent.present(content);
      },
      relinquish() {
        if (!isCurrent()) return;
        parent.relinquish();
      },
    };
  }, [parent, scopeKey]);
}

export function SwitchDestinationProvider({
  value,
  children,
}: {
  value: SwitchDestination | null;
  children: ReactNode;
}) {
  return <SwitchDestinationContext value={value}>{children}</SwitchDestinationContext>;
}

export function useSwitchDestination(): SwitchDestination | null {
  return useContext(SwitchDestinationContext);
}

function getFirstContentDetail(
  content: FirstContent | null,
): WorkspaceSwitchWait | WorkspaceSwitchUsableView | null {
  if (!content) return null;
  if (content.kind === "waiting") return content.reason;
  return content.view;
}

/** Reports committed wait or usable content for the active switch branch in layout phase. */
export function useSwitchDestinationReport(
  destination: SwitchDestination | null,
  content: FirstContent | null,
): void {
  const kind = content?.kind ?? null;
  const detail = getFirstContentDetail(content);
  useLayoutEffect(() => {
    if (!destination || !kind || !detail) return;
    if (kind === "waiting") {
      destination.present({ kind: "waiting", reason: detail as WorkspaceSwitchWait });
    } else {
      destination.present({ kind: "usable", view: detail as WorkspaceSwitchUsableView });
    }
  }, [destination, kind, detail]);
}

export function WorkspaceSwitchDeck({ children }: { children: ReactNode }) {
  const runtime = useContext(SwitchContext);
  if (!runtime) {
    return <View style={rnStyles.deck}>{children}</View>;
  }
  return <SwitchDeck runtime={runtime}>{children}</SwitchDeck>;
}

function SwitchDeck({
  runtime: { maskVisible, indicatorVisible },
  children,
}: {
  runtime: SwitchControllerRuntime;
  children: ReactNode;
}) {
  const deckProps = useAnimatedProps(
    () => ({
      pointerEvents: maskVisible.value ? ("none" as const) : ("auto" as const),
      accessibilityElementsHidden: maskVisible.value,
      importantForAccessibility: maskVisible.value
        ? ("no-hide-descendants" as const)
        : ("auto" as const),
    }),
    null,
    undefined,
  );
  const maskStyle = useAnimatedStyle(
    () => ({
      opacity: maskVisible.value ? 1 : 0,
      pointerEvents: maskVisible.value ? ("auto" as const) : ("none" as const),
    }),
    [maskVisible],
  );
  const maskProps = useAnimatedProps(
    () => ({
      accessibilityViewIsModal: maskVisible.value,
      accessibilityElementsHidden: !maskVisible.value,
      importantForAccessibility: maskVisible.value
        ? ("auto" as const)
        : ("no-hide-descendants" as const),
    }),
    null,
    undefined,
  );
  const indicatorStyle = useAnimatedStyle(
    () => ({
      opacity: indicatorVisible.value ? 1 : 0,
    }),
    [indicatorVisible],
  );
  const indicatorProps = useAnimatedProps(
    () => ({
      accessibilityElementsHidden: !indicatorVisible.value,
      importantForAccessibility: indicatorVisible.value
        ? ("auto" as const)
        : ("no-hide-descendants" as const),
    }),
    null,
    undefined,
  );
  // Keep Animated.View hosts on plain RN styles; Unistyles-generated styles on
  // Reanimated nodes can crash when both mutate the same Fabric node on theme change.
  // Keep the centered indicator mounted at a fixed parent/index with constant props so
  // Android's ProgressBarContainerView never recreates its inner ProgressBar mid-wait.
  return (
    <View style={rnStyles.deck} collapsable={false}>
      <Animated.View style={rnStyles.deck} animatedProps={deckProps} collapsable={false}>
        {children}
      </Animated.View>
      <Animated.View
        testID="workspace-switch-mask"
        animatedProps={maskProps}
        style={[rnStyles.overlay, maskStyle]}
        collapsable={false}
      >
        <View style={styles.maskSurface} />
      </Animated.View>
      <Animated.View
        testID="workspace-switch-indicator-host"
        pointerEvents="none"
        animatedProps={indicatorProps}
        style={[rnStyles.overlay, indicatorStyle]}
        collapsable={false}
      >
        <LoadingState testID="workspace-switch-indicator" />
      </Animated.View>
    </View>
  );
}

const rnStyles = RNStyleSheet.create({
  deck: { flex: 1 },
  overlay: {
    ...RNStyleSheet.absoluteFill,
  },
});

const styles = StyleSheet.create((theme) => ({
  maskSurface: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
}));
