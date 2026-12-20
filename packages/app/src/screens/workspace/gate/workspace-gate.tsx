import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import {
  SwitchDestinationProvider,
  useSwitchDestinationReport,
  WorkspaceSwitchBodyMask,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import { WorkspaceGateHeader } from "@/screens/workspace/header";
import { PostUnarchiveRevealHoldsProvider } from "@/screens/workspace/post-unarchive-reveal-holds";
import { SheetPaneHostProvider } from "@/screens/workspace/sheet-pane";
import type { GatedWorkspaceRouteState } from "@/screens/workspace/workspace-route-state";
import { renderWorkspaceRouteGate } from "@/screens/workspace/workspace-route-state-views";
import { useWorkspaceRef } from "@/workspace/context";
import type { WorkspaceGateState } from "./use-workspace-gate";

const SWITCH_ERROR_USABLE: FirstContent = { kind: "usable", view: "error" };
const SWITCH_RECOVERY_USABLE: FirstContent = { kind: "usable", view: "recovery" };

function resolveGateSwitchReport(cover: GatedWorkspaceRouteState | null): FirstContent | null {
  if (!cover || cover.kind === "loading") return null;
  if (cover.kind === "unreachable" || cover.kind === "recoveryInspectionFailed") {
    return SWITCH_ERROR_USABLE;
  }
  return SWITCH_RECOVERY_USABLE;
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
    if (destination && isRouteFocused && hasLaidOutRef.current) {
      destination.laidOut();
    }
  }, [destination, isRouteFocused]);
  return (
    <View style={styles.probe} pointerEvents="none" collapsable={false} onLayout={handleLayout} />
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
  useSwitchDestinationReport(switchDestination, resolveGateSwitchReport(cover));

  return (
    <View style={styles.host}>
      {/* The probe and the cover are siblings, so each needs its own key per workspace. */}
      <SwitchLaidOutProbe
        key={`probe:${workspaceKey}`}
        destination={switchDestination}
        isRouteFocused={isFocused}
      />
      {gate.isContentMounted ? (
        <View
          style={isHoldingHandoff ? styles.hiddenContent : styles.visibleContent}
          pointerEvents={isHoldingHandoff ? "none" : "auto"}
          accessibilityElementsHidden={isHoldingHandoff}
          importantForAccessibility={isHoldingHandoff ? "no-hide-descendants" : "auto"}
        >
          <PostUnarchiveRevealHoldsProvider holds={isHoldingHandoff ? gate.revealHolds : null}>
            <SheetPaneHostProvider value={sheetPaneHost}>{children}</SheetPaneHostProvider>
          </PostUnarchiveRevealHoldsProvider>
        </View>
      ) : null}
      {cover ? (
        <View key={`cover:${workspaceKey}`} style={styles.overlay}>
          <SwitchDestinationProvider value={switchDestination}>
            <View style={styles.gateScreen}>
              <View style={styles.gateRow}>
                <View style={styles.gateColumn}>
                  <WorkspaceGateHeader />
                  <GateContent>
                    {renderWorkspaceRouteGate({
                      serverId,
                      state: cover,
                      isRouteFocused: isFocused,
                      actions: gate.actions,
                    })}
                  </GateContent>
                </View>
              </View>
            </View>
          </SwitchDestinationProvider>
        </View>
      ) : null}
    </View>
  );
}

/** What the gate shows under its header, which is the part a switch covers. */
function GateContent({ children }: { children: ReactNode }) {
  return (
    <View style={styles.gateContent}>
      {children}
      <WorkspaceSwitchBodyMask />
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
