import { watchdog } from "@/watchdog";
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
import { Keyboard, StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, {
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  ReduceMotion,
  withDelay,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { runOnUISync } from "react-native-worklets";
import { NavigationContainerRefContext } from "expo-router/react-navigation";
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
import { afterPaintScheduler } from "@/utils/after-paint-scheduler";
import type { WorkspaceRef } from "@/workspace/ref";
import { SettledPanelContext } from "./settled-panel";
import { subscribeMobilePanelSelection } from "./selection";
import {
  createWorkspaceSwitch,
  createWorkspaceSwitchCommand,
  loadingSwitchContent,
  SWITCH_ERROR_CONTENT,
  type FirstContent,
  type SwitchDestination,
  type WorkspaceSwitchCommand,
  type WorkspaceSwitchController,
} from "./workspace-switch";

export { loadingSwitchContent, SWITCH_ERROR_CONTENT };
export type { FirstContent, SwitchDestination, WorkspaceSwitchCommand };

/** Switches that finish sooner than this never show a spinner behind the closing drawer. */
export const SWITCH_SPINNER_DELAY_MS = 180;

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

/** Runs on the UI thread, so a busy JS thread neither delays the cover nor its spinner. */
function applySwitchPresentation(
  covering: SharedValue<boolean>,
  spinnerOpacity: SharedValue<number>,
  nextCovering: boolean,
): void {
  "worklet";
  covering.value = nextCovering;
  // The delay is not motion, so reduced-motion settings must not skip it.
  spinnerOpacity.value = nextCovering
    ? withDelay(
        SWITCH_SPINNER_DELAY_MS,
        withTiming(1, { duration: 0, reduceMotion: ReduceMotion.Never }),
        ReduceMotion.Never,
      )
    : 0;
}

interface SwitchControllerRuntime {
  controller: WorkspaceSwitchController;
  covering: SharedValue<boolean>;
  spinnerOpacity: SharedValue<number>;
}

function createRuntime(
  covering: SharedValue<boolean>,
  spinnerOpacity: SharedValue<number>,
  overrides?: {
    prepare?: (destination: ActiveWorkspaceSelection) => () => void;
    navigate?: (destination: ActiveWorkspaceSelection) => void;
  },
): SwitchControllerRuntime {
  const controller = createWorkspaceSwitch({
    diagnostics: watchdog?.workspaceSwitch,
    present(next) {
      if (isWeb) {
        applySwitchPresentation(covering, spinnerOpacity, next.covering);
        return;
      }
      runOnUISync(applySwitchPresentation, covering, spinnerOpacity, next.covering);
    },
    prepare: overrides?.prepare ?? prepareHistory,
    navigate:
      overrides?.navigate ??
      (({ serverId, workspaceId }) => navigateToWorkspace({ serverId, workspaceId })),
    afterPaint: afterPaintScheduler,
  });
  return { controller, covering, spinnerOpacity };
}

const SwitchContext = createContext<SwitchControllerRuntime | null>(null);
const SwitchDestinationContext = createContext<SwitchDestination | null>(null);
const noopUnsubscribe = () => {};

/**
 * Provides the single persistent center-viewport switch controller and UI-thread cover state
 * for this window.
 */
export function WorkspaceSwitchProvider({
  children,
  overrides,
  bindNavigation = true,
}: {
  children: ReactNode;
  overrides?: {
    prepare?: (destination: ActiveWorkspaceSelection) => () => void;
    navigate?: (destination: ActiveWorkspaceSelection) => void;
  };
  /** Set false in isolated harnesses that mount outside a NavigationContainer. */
  bindNavigation?: boolean;
}) {
  const covering = useSharedValue(false);
  const spinnerOpacity = useSharedValue(0);
  const [runtime] = useState(() => createRuntime(covering, spinnerOpacity, overrides));
  const { controller } = runtime;
  const settled = useContext(SettledPanelContext);

  useLayoutEffect(() => {
    const stopSelection = subscribeMobilePanelSelection(controller.select);
    const stopSettlement = settled.subscribe(controller.select);
    const stopExternalNavigate = registerBeforeNavigateToWorkspaceListener(
      controller.beforeExternalNavigation,
    );
    return () => {
      stopSelection();
      stopSettlement();
      stopExternalNavigate();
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
  const navigation = useContext(NavigationContainerRefContext);
  useLayoutEffect(() => {
    if (!navigation) return;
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
      pressClock: watchdog?.now,
      isCompactNative: () => isNative && stateRef.current.isCompact,
      getController: () => stateRef.current.runtime?.controller ?? null,
      getFocusedWorkspace: getFocusedWorkspaceSelection,
      getSettledPanel: () => stateRef.current.settled.getState(),
      dismissKeyboard: () => Keyboard.dismiss(),
      closeWorkspaceSidebar: () => {
        usePanelStore.getState().closeWorkspaceSidebar();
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
 * Returns a stable reader for whether any compact native workspace switch is active.
 * Never subscribes the caller to switch state.
 */
export function useGetIsWorkspaceSwitchActive(): () => boolean {
  const controller = useContext(SwitchContext)?.controller ?? null;
  return useCallback(() => controller?.isActive() ?? false, [controller]);
}

/**
 * Returns a stable subscriber notified whenever compact native workspace switch activity flips
 * between idle and active.
 */
export function useSubscribeToWorkspaceSwitchActivity(): (listener: () => void) => () => void {
  const controller = useContext(SwitchContext)?.controller ?? null;
  return useCallback(
    (listener: () => void) =>
      controller ? controller.subscribeActivity(listener) : noopUnsubscribe,
    [controller],
  );
}

/** True from the start of a compact native workspace switch until its destination has painted. */
export function useIsWorkspaceSwitchActive(): boolean {
  const subscribe = useSubscribeToWorkspaceSwitchActivity();
  const getSnapshot = useGetIsWorkspaceSwitchActive();
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Mounts `children` once the switch the caller mounted into has ended, or at once outside one, and
 * keeps them through later switches. For what nothing on screen needs before the reveal; `needed`
 * mounts them regardless.
 */
export function AfterWorkspaceSwitch({
  needed = false,
  children,
}: {
  needed?: boolean;
  children: ReactNode;
}) {
  const settled = useReadyAfterWorkspaceSwitch();
  return settled || needed ? children : null;
}

/** Once a resource is needed, keep it live even if the focused tab changes before reveal. */
export function useReadyAfterWorkspaceSwitch(key?: string, needed = false): boolean {
  const subscribe = useSubscribeToWorkspaceSwitchActivity();
  const getIsActive = useGetIsWorkspaceSwitchActive();
  const readiness = useMemo(() => ({ key, ready: false }), [key]);
  const read = useCallback(() => {
    readiness.ready ||= needed || !getIsActive();
    return readiness.ready;
  }, [getIsActive, needed, readiness]);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Returns a stable runner for work that nothing on screen needs before a switch reveals its
 * destination. Work runs at once outside a switch, otherwise when the switch ends; calling what the
 * runner returns drops work that has not run. Never subscribes the caller to switch state.
 */
export function useRunAfterWorkspaceSwitch(): (work: () => void) => () => void {
  const subscribe = useSubscribeToWorkspaceSwitchActivity();
  const getIsActive = useGetIsWorkspaceSwitchActive();
  return useCallback(
    (work: () => void) => {
      if (!getIsActive()) {
        work();
        return noopUnsubscribe;
      }
      const stop = subscribe(() => {
        if (getIsActive()) return;
        stop();
        work();
      });
      return stop;
    },
    [subscribe, getIsActive],
  );
}

/** Delay both ends of a host observation until reveal. Stop notifying the old view immediately. */
export function useWorkspaceSwitchSubscription(subscribe: (notify: () => void) => () => void) {
  const runAfterSwitch = useRunAfterWorkspaceSwitch();
  const isSwitching = useGetIsWorkspaceSwitchActive();
  return useCallback(
    (notify: () => void) => {
      let live = true;
      let stop: (() => void) | undefined;
      const deferred = isSwitching();
      const cancel = runAfterSwitch(() => {
        stop = subscribe(() => {
          if (live) notify();
        });
        // The store may have changed since useSyncExternalStore checked it at commit.
        if (deferred) notify();
      });
      return () => {
        live = false;
        cancel();
        if (stop) runAfterSwitch(stop);
      };
    },
    [subscribe, isSwitching, runAfterSwitch],
  );
}

/** The same wait as a promise, for a read that is already asynchronous. */
export function useWaitForWorkspaceSwitch(): () => Promise<void> {
  const runAfterSwitch = useRunAfterWorkspaceSwitch();
  return useCallback(
    () => new Promise<void>((resolve) => void runAfterSwitch(resolve)),
    [runAfterSwitch],
  );
}

/**
 * Reads the active opening attempt for the matching focused workspace destination only.
 * Returns null for outgoing workspaces.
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
      measure: parent.measure
        ? (signal) => {
            if (isCurrent()) parent.measure?.(signal);
          }
        : undefined,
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

/** Reports the committed branch of the active switch destination in layout phase. */
export function useSwitchDestinationReport(
  destination: SwitchDestination | null,
  content: FirstContent | null,
): void {
  useLayoutEffect(() => {
    if (!destination || !content) return;
    destination.present(content);
  }, [destination, content]);
}

export function WorkspaceSwitchDeck({ children }: { children: ReactNode }) {
  const runtime = useContext(SwitchContext);
  if (!runtime) {
    return <View style={rnStyles.deck}>{children}</View>;
  }
  return <SwitchDeck runtime={runtime}>{children}</SwitchDeck>;
}

function SwitchDeck({
  runtime: { covering, spinnerOpacity },
  children,
}: {
  runtime: SwitchControllerRuntime;
  children: ReactNode;
}) {
  const deckProps = useAnimatedProps(
    () => ({
      pointerEvents: covering.value ? ("none" as const) : ("auto" as const),
      accessibilityElementsHidden: covering.value,
      importantForAccessibility: covering.value
        ? ("no-hide-descendants" as const)
        : ("auto" as const),
    }),
    null,
    undefined,
  );
  const maskStyle = useAnimatedStyle(
    () => ({
      opacity: covering.value ? 1 : 0,
      pointerEvents: covering.value ? ("auto" as const) : ("none" as const),
    }),
    [covering],
  );
  const maskProps = useAnimatedProps(
    () => ({
      accessibilityViewIsModal: covering.value,
      accessibilityElementsHidden: !covering.value,
      importantForAccessibility: covering.value
        ? ("auto" as const)
        : ("no-hide-descendants" as const),
    }),
    null,
    undefined,
  );
  const indicatorStyle = useAnimatedStyle(
    () => ({
      opacity: spinnerOpacity.value,
    }),
    [spinnerOpacity],
  );
  const indicatorProps = useAnimatedProps(
    () => ({
      accessibilityElementsHidden: !spinnerOpacity.value,
      importantForAccessibility: spinnerOpacity.value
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
