import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { schedulePostCommitTask } from "@/agent-stream/post-commit-task";
import { MenuHeader } from "@/components/headers/menu-header";
import { isWeb } from "@/constants/platform";
import {
  SWITCH_ERROR_CONTENT,
  SwitchDestinationProvider,
  SwitchMountMarker,
  useSwitchDestinationReport,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane";
import type { GatedWorkspaceRouteState } from "@/screens/workspace/workspace-route-state";
import {
  renderWorkspaceRouteGate,
  resolveWorkspaceLoadingSwitchContent,
} from "@/screens/workspace/workspace-route-state-views";
import { watchdog } from "@/watchdog";
import { useWorkspaceRef } from "@/workspace/context";
import type { WorkspaceGateState } from "./use-workspace-gate";

const SWITCH_RECOVERY_CONTENT: FirstContent = { kind: "fallthrough", view: "recovery" };

/** Single readiness mapping for gated route states, shared by the JS report and native mount marker. */
export function resolveGateSwitchContent(
  cover: GatedWorkspaceRouteState | null,
): FirstContent | null {
  if (!cover) return null;
  if (cover.kind === "loading") {
    return resolveWorkspaceLoadingSwitchContent(cover.waitingFor);
  }
  if (cover.kind === "unreachable" || cover.kind === "recoveryInspectionFailed") {
    return SWITCH_ERROR_CONTENT;
  }
  return SWITCH_RECOVERY_CONTENT;
}

export interface RetainedGateSwitchMount {
  readonly workspaceKey: string;
  readonly switchId: number;
  readonly liftOnMount: boolean;
}

/**
 * Retains the destination switch identity for a workspace across post-finish re-renders so that if
 * Fabric coalesces Commit 1 (switch active) and Commit 2 (`switchDestination` cleared after
 * `finishIfReady`) before the UI thread pulls the first mount transaction, `SwitchMountMarker`
 * still attaches with `switchId` and lifts the native cover.
 */
export function resolveRetainedGateSwitchMount(
  previous: RetainedGateSwitchMount | null,
  input: {
    workspaceKey: string;
    switchDestination: SwitchDestination | null;
    isFocused: boolean;
    cover: GatedWorkspaceRouteState | null;
  },
): RetainedGateSwitchMount {
  const liftOnMount = resolveGateSwitchContent(input.cover)?.kind === "fallthrough";
  if (input.isFocused && input.switchDestination) {
    return {
      workspaceKey: input.workspaceKey,
      switchId: input.switchDestination.id,
      liftOnMount,
    };
  }
  if (previous && previous.workspaceKey === input.workspaceKey) {
    return previous;
  }
  return {
    workspaceKey: input.workspaceKey,
    switchId: 0,
    liftOnMount: false,
  };
}

/**
 * Tells an opening workspace switch cover once the screen has a size. It covers the gate and is
 * keyed by workspace, so a screen rebound to another workspace is measured again.
 */
function SwitchLaidOutProbe({
  destination,
  isRouteFocused,
}: {
  destination: SwitchDestination | null;
  isRouteFocused: boolean;
}) {
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const hasLaidOutRef = useRef(false);
  const probeRef = useRef<View>(null);
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const layout = event?.nativeEvent?.layout;
      if (layout && layout.width <= 0 && layout.height <= 0) {
        return;
      }
      hasLaidOutRef.current = true;
      if (isRouteFocused) {
        destinationRef.current?.laidOut();
      }
    },
    [isRouteFocused],
  );
  useLayoutEffect(() => {
    if (!destination || !isRouteFocused) return;
    watchdog?.workspaceSwitch.committed(destination.id);
    if (hasLaidOutRef.current) {
      destination.laidOut();
      return;
    }
    // The commit has already computed the layout, but the layout event that says so is delivered by
    // a UI frame, behind the effects of this commit and behind its mount. Report the size in a
    // microtask after commitRoot finishes: the Fabric mount transaction is already on its way to
    // the UI thread, and running ahead of macrotasks keeps passive effects and inbound WebSocket
    // updates from delaying native cover uncover past CF's didMountItems().
    const { width, height } = probeRef.current!.getBoundingClientRect();
    if (width <= 0 && height <= 0) return;
    return schedulePostCommitTask(() => {
      hasLaidOutRef.current = true;
      destination.laidOut();
    });
  }, [destination, isRouteFocused]);
  return (
    <View
      ref={probeRef}
      style={styles.probe}
      pointerEvents="none"
      collapsable={false}
      onLayout={handleLayout}
    />
  );
}

export interface WorkspaceGateProps {
  gate: WorkspaceGateState;
  isFocused: boolean;
  switchDestination: SwitchDestination | null;
  children: ReactNode;
}

/**
 * Shows the route gate over the workspace until it can be used. Through a post-unarchive handoff the
 * content mounts hidden beneath the gate, so it can lay out before it is revealed.
 */
export function WorkspaceGate({
  gate,
  isFocused,
  switchDestination,
  children,
}: WorkspaceGateProps) {
  const { serverId, key: workspaceKey } = useWorkspaceRef();
  const { cover, isHoldingHandoff, isPaneRouteFocused } = gate;
  // What the content's sheets need from this workspace.
  const sheetPaneHost = useMemo(
    () => ({ isWorkspaceFocused: isPaneRouteFocused }),
    [isPaneRouteFocused],
  );
  const retainedMountRef = useRef<RetainedGateSwitchMount | null>(null);
  const retainedMount = resolveRetainedGateSwitchMount(retainedMountRef.current, {
    workspaceKey,
    switchDestination,
    isFocused,
    cover,
  });
  retainedMountRef.current = retainedMount;

  // Loading covers report through `WorkspaceLoading` via `resolveWorkspaceLoadingSwitchContent`.
  const gateSwitchReport = cover?.kind === "loading" ? null : resolveGateSwitchContent(cover);
  useSwitchDestinationReport(switchDestination, gateSwitchReport);

  return (
    <View style={styles.host}>
      {/* The probe, marker, and cover are siblings, so each needs its own key per workspace. */}
      <SwitchLaidOutProbe
        key={`probe:${workspaceKey}`}
        destination={switchDestination}
        isRouteFocused={isFocused}
      />
      <SwitchMountMarker
        key={`marker:${workspaceKey}`}
        switchId={retainedMount.switchId}
        liftOnMount={retainedMount.liftOnMount}
      />
      {gate.isContentMounted ? (
        <View
          style={isHoldingHandoff ? styles.hiddenContent : styles.visibleContent}
          pointerEvents={isHoldingHandoff ? "none" : "auto"}
          accessibilityElementsHidden={isHoldingHandoff}
          importantForAccessibility={isHoldingHandoff ? "no-hide-descendants" : "auto"}
        >
          <SheetPaneHostProvider value={sheetPaneHost}>{children}</SheetPaneHostProvider>
        </View>
      ) : null}
      {cover ? (
        <View key={`cover:${workspaceKey}`} style={styles.overlay}>
          <SwitchDestinationProvider value={switchDestination}>
            <View style={styles.gateScreen}>
              <View style={styles.gateRow}>
                <View style={styles.gateColumn}>
                  <MenuHeader verticalBarActive={isFocused} />
                  <View style={styles.gateContent}>
                    {renderWorkspaceRouteGate({
                      serverId,
                      state: cover,
                      isRouteFocused: isFocused,
                      actions: gate.actions,
                    })}
                  </View>
                </View>
              </View>
            </View>
          </SwitchDestinationProvider>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  host: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    // Isolate the overlay stacking context so the left sidebar overlay stays above gated screens on web.
    zIndex: 0,
  },
  visibleContent: {
    flex: 1,
    minHeight: 0,
  },
  hiddenContent: {
    flex: 1,
    minHeight: 0,
    ...(isWeb ? ({ visibility: "hidden" } as const) : { opacity: 0 }),
  },
  probe: {
    ...StyleSheet.absoluteFill,
  },
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
    backgroundColor: theme.colors.surface0,
  },
  gateScreen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  gateRow: {
    zIndex: 0,
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    alignItems: "stretch",
  },
  gateColumn: {
    flex: 1,
    minHeight: 0,
  },
  gateContent: {
    flex: 1,
    minHeight: 0,
  },
}));
