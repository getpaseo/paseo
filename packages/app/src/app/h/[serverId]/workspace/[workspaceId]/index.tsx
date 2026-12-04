import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigation } from "expo-router/react-navigation";
import {
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { RetainedPanel } from "@/components/retained-panel";
import {
  type ActiveWorkspaceSelection,
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { ResizeHandle } from "@/components/resize-handle";
import { useWorkspaceSplitStore } from "@/stores/workspace-split-store";
import {
  resolveWorkspaceSplitIndex,
  resolveWorkspaceSplitOffsets,
  resolveWorkspaceSplitView,
  type WorkspaceSplitView,
} from "@/screens/workspace/workspace-split-view";
import type { WindowChromeCorners } from "@/utils/desktop-window";
import { WindowChromeRegion } from "@/utils/desktop-window";
import { usePointerDownCapture } from "@/hooks/use-pointer-down-capture";
import { useWorkspaceDeckDropTarget } from "@/screens/workspace/workspace-deck-drop";
import { WorkspaceDeckDropZones } from "@/screens/workspace/workspace-deck-drop-zones";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { WorkspaceScreen } from "@/screens/workspace/workspace-screen";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  areRetainedWorkspaceSelectionListsEqual,
  areWorkspaceSelectionsEqual,
  getNextWorkspaceDeckExpirationDelay,
  getWorkspaceSelectionKey,
  orderWorkspaceSelectionsForStableRender,
  reconcileRetainedWorkspaceSelections,
  resolveWorkspaceDeckRetentionLimit,
  type RetainedWorkspaceSelection,
  resolveWorkspaceDeckEntries,
  shouldKeepWorkspaceDeckEntryMounted,
} from "@/screens/workspace/workspace-deck-retention";
import {
  decodeWorkspaceIdFromPathSegment,
  parseWorkspaceOpenIntent,
  type WorkspaceOpenIntent,
} from "@/utils/host-routes";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit,
} from "@/utils/host-route-browser";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { isNative, isWeb } from "@/constants/platform";
import { RenderProfile } from "@/utils/render-profiler";

function getParamValue(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const firstValue = value[0];
    return typeof firstValue === "string" ? firstValue.trim() : "";
  }
  return "";
}

function getOpenIntentTarget(openIntent: WorkspaceOpenIntent): WorkspaceTabTarget {
  if (openIntent.kind === "agent") {
    return { kind: "agent", agentId: openIntent.agentId };
  }
  if (openIntent.kind === "terminal") {
    return { kind: "terminal", terminalId: openIntent.terminalId };
  }
  if (openIntent.kind === "file") {
    return { kind: "file", path: openIntent.path };
  }
  if (openIntent.kind === "setup") {
    return { kind: "setup", workspaceId: openIntent.workspaceId };
  }
  return { kind: "draft", draftId: openIntent.draftId };
}

// COMPAT(workspace-open-url): added in v0.12.0, remove after 2027-01-22.
// Bookmarks and older clients still send ?open=; internal navigation uses pending model state.
function stripOpenSearchParamFromBrowserUrl() {
  if (!isWeb || typeof window === "undefined") {
    return;
  }
  const url = new URL(window.location.href);
  if (!url.searchParams.has("open")) {
    return;
  }
  url.searchParams.delete("open");
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute(`${url.pathname}${url.search}${url.hash}`);
}

function clearConsumedOpenIntent(input: {
  navigation: { setParams: (params: { open?: string | undefined }) => void };
}) {
  input.navigation.setParams({ open: undefined });
  if (isWeb) {
    // Expo commits the incoming browser URL after setParams. Strip the consumed legacy input
    // after that commit so it cannot be restored into the address bar and replayed on reload.
    window.setTimeout(stripOpenSearchParamFromBrowserUrl, 0);
  }
}

export default function HostWorkspaceIndexRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <HostWorkspaceRouteContent />
    </HostRouteBootstrapBoundary>
  );
}

function HostWorkspaceRouteContent() {
  const navigation = useNavigation();
  const params = useLocalSearchParams<{
    serverId?: string | string[];
    workspaceId?: string | string[];
    open?: string | string[];
  }>();
  const serverId = getParamValue(params.serverId);
  const workspaceValue = getParamValue(params.workspaceId);
  const workspaceId = workspaceValue
    ? (decodeWorkspaceIdFromPathSegment(workspaceValue) ?? "")
    : "";
  const openValue = getParamValue(params.open);
  // A restored workspace with no open chat has nothing else demanding its host's directory on a
  // phone, where the sidebar only demands while its panel is active. Without demand the deck
  // waits on workspace hydration that never starts.
  useDirectoryDemand(serverId);
  useEffect(() => {
    if (!serverId || !workspaceId) {
      return;
    }
    stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
  }, [serverId, workspaceId]);

  useLayoutEffect(() => {
    if (!openValue || !serverId || !workspaceId) return;
    const openIntent = parseWorkspaceOpenIntent(openValue);
    if (openIntent) {
      prepareWorkspaceTab(
        {
          serverId,
          workspaceId,
          target: getOpenIntentTarget(openIntent),
          pin: openIntent.kind === "agent",
        },
        { openTab: useWorkspaceLayoutStore.getState().deferOpenTab },
      );
    }
    clearConsumedOpenIntent({
      navigation: navigation as unknown as {
        setParams: (params: { open?: string | undefined }) => void;
      },
    });
  }, [navigation, openValue, serverId, workspaceId]);

  return <WorkspaceDeck />;
}

function WorkspaceDeck() {
  // The compiler caches render-time Date.now() without this directive.
  "use no memo";

  const activeSelection = useActiveWorkspaceSelection();
  const splitView = useWorkspaceSplitDeckView(activeSelection);
  const visibleSelections = useMemo(
    () =>
      splitView
        ? splitView.workspaces.filter(
            (selection) => !areWorkspaceSelectionsEqual(selection, activeSelection),
          )
        : [],
    [activeSelection, splitView],
  );
  const [retainedSelections, setRetainedSelections] = useState<RetainedWorkspaceSelection[]>(() =>
    activeSelection ? [{ selection: activeSelection, inactiveSince: null }] : [],
  );
  const unmountWorkspaceSelection = useCallback((selection: ActiveWorkspaceSelection) => {
    setRetainedSelections((current) =>
      current.filter((entry) => !areWorkspaceSelectionsEqual(entry.selection, selection)),
    );
  }, []);

  const reconciliationNow = Date.now();
  const nextRetainedSelections = useMemo(
    () =>
      reconcileRetainedWorkspaceSelections({
        currentEntries: retainedSelections,
        activeSelection,
        visibleSelections,
        now: reconciliationNow,
        maxMountedWorkspaces: resolveWorkspaceDeckRetentionLimit({ isNative }),
      }),
    [activeSelection, reconciliationNow, retainedSelections, visibleSelections],
  );
  const renderedSelections = useMemo(
    () =>
      orderWorkspaceSelectionsForStableRender(
        nextRetainedSelections.map((entry) => entry.selection),
      ),
    [nextRetainedSelections],
  );
  const renderedEntries = useMemo(
    () => resolveWorkspaceDeckEntries({ selections: renderedSelections, activeSelection }),
    [activeSelection, renderedSelections],
  );

  useLayoutEffect(() => {
    if (!areRetainedWorkspaceSelectionListsEqual(retainedSelections, nextRetainedSelections)) {
      setRetainedSelections(nextRetainedSelections);
    }
  }, [nextRetainedSelections, retainedSelections]);

  useEffect(() => {
    const expirationDelay = getNextWorkspaceDeckExpirationDelay({
      entries: nextRetainedSelections,
      activeSelection,
      now: reconciliationNow,
    });
    if (expirationDelay === null) {
      return;
    }
    const timeout = setTimeout(() => {
      setRetainedSelections((current) =>
        reconcileRetainedWorkspaceSelections({
          currentEntries: current,
          activeSelection,
          visibleSelections,
          now: Date.now(),
          maxMountedWorkspaces: resolveWorkspaceDeckRetentionLimit({ isNative }),
        }),
      );
    }, expirationDelay + 1);
    return () => clearTimeout(timeout);
  }, [activeSelection, nextRetainedSelections, reconciliationNow, visibleSelections]);

  const canSplitWorkspaces = useWorkspaceLayoutStore((state) => state.layoutMode === "split-panes");
  const deckRef = useRef<View>(null);
  useWorkspaceDeckDropTarget(deckRef, canSplitWorkspaces);
  const [deckWidth, setDeckWidth] = useState(0);
  const handleDeckLayout = useCallback((event: LayoutChangeEvent) => {
    setDeckWidth(event.nativeEvent.layout.width);
  }, []);

  return (
    <RenderProfile id="WorkspaceDeck">
      <View ref={deckRef} collapsable={false} style={styles.deck} onLayout={handleDeckLayout}>
        {renderedEntries.map(({ selection, active }) => {
          return (
            <WorkspaceDeckEntry
              key={getWorkspaceSelectionKey(selection)}
              selection={selection}
              active={active}
              splitPlacement={resolveSplitPlacement(splitView, selection)}
              onUnmountInactive={unmountWorkspaceSelection}
            />
          );
        })}
        {splitView
          ? splitView.workspaces
              .slice(0, -1)
              .map((leftSelection, index) => (
                <WorkspaceSplitDivider
                  key={getWorkspaceSelectionKey(leftSelection)}
                  index={index}
                  splitView={splitView}
                  deckWidth={deckWidth}
                />
              ))
          : null}
        {canSplitWorkspaces ? <WorkspaceDeckDropZones /> : null}
      </View>
    </RenderProfile>
  );
}

/**
 * The split shown in the deck. Only pane-splitting layouts show two workspaces; other layouts keep
 * the saved split and show the active workspace alone.
 */
function useWorkspaceSplitDeckView(
  activeSelection: ActiveWorkspaceSelection | null,
): WorkspaceSplitView | null {
  const split = useWorkspaceSplitStore((state) => state.split);
  const enabled = useWorkspaceLayoutStore((state) => state.layoutMode === "split-panes");
  const activeServerId = activeSelection?.serverId ?? null;
  const activeWorkspaceId = activeSelection?.workspaceId ?? null;
  const previousActiveRef = useRef<ActiveWorkspaceSelection | null>(activeSelection);

  // Layout effect so a sidebar navigation that replaces the focused side never paints the
  // workspace alone for a frame.
  useLayoutEffect(() => {
    const previous = previousActiveRef.current;
    const next =
      activeServerId && activeWorkspaceId
        ? { serverId: activeServerId, workspaceId: activeWorkspaceId }
        : null;
    previousActiveRef.current = next;
    useWorkspaceSplitStore.getState().followActive({ previous, next });
  }, [activeServerId, activeWorkspaceId]);

  return useMemo(
    () => resolveWorkspaceSplitView({ split, active: activeSelection, enabled }),
    [activeSelection, enabled, split],
  );
}

const WORKSPACE_SPLIT_DIVIDER_GROUP_ID = "workspace-split";

function WorkspaceSplitDivider({
  index,
  splitView,
  deckWidth,
}: {
  index: number;
  splitView: WorkspaceSplitView;
  deckWidth: number;
}) {
  const handleResize = useCallback((_groupId: string, nextSizes: number[]) => {
    useWorkspaceSplitStore.getState().setSizes(nextSizes);
  }, []);
  const boundary = (resolveWorkspaceSplitOffsets(splitView.sizes)[index + 1] ?? 0) * 100;
  const dividerStyle = useMemo(
    () =>
      StyleSheet.compose<ViewStyle, ViewStyle, ViewStyle>(styles.splitDivider, {
        left: `${boundary}%`,
      }),
    [boundary],
  );
  return (
    <View style={dividerStyle}>
      <ResizeHandle
        testID={`workspace-deck-split-resize-handle-${index}`}
        direction="horizontal"
        groupId={WORKSPACE_SPLIT_DIVIDER_GROUP_ID}
        index={index}
        sizes={splitView.sizes}
        containerSize={deckWidth}
        onPreviewResizeSplit={handleResize}
        onResizeSplit={handleResize}
      />
    </View>
  );
}

/** Where a deck entry sits in the split, or null when the split does not show it. */
interface SplitPlacement {
  index: number;
  count: number;
  offset: number;
  size: number;
}

function resolveSplitPlacement(
  splitView: WorkspaceSplitView | null,
  selection: ActiveWorkspaceSelection,
): SplitPlacement | null {
  if (!splitView) return null;
  const index = resolveWorkspaceSplitIndex(splitView, selection);
  if (index === null) return null;
  return {
    index,
    count: splitView.workspaces.length,
    offset: resolveWorkspaceSplitOffsets(splitView.sizes)[index] ?? 0,
    size: splitView.sizes[index] ?? 0,
  };
}

function resolveSplitSideStyle(placement: SplitPlacement | null): StyleProp<ViewStyle> {
  if (!placement) return undefined;
  return StyleSheet.compose<ViewStyle, ViewStyle, ViewStyle>(styles.splitSide, {
    left: `${placement.offset * 100}%`,
    width: `${placement.size * 100}%`,
  });
}

function WorkspaceDeckEntry({
  selection,
  active,
  splitPlacement,
  onUnmountInactive,
}: {
  selection: ActiveWorkspaceSelection;
  active: boolean;
  splitPlacement: SplitPlacement | null;
  onUnmountInactive: (selection: ActiveWorkspaceSelection) => void;
}) {
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(selection.serverId);
  const workspaceExists = useWorkspaceExists(selection.serverId, selection.workspaceId);
  const shouldKeepMounted = shouldKeepWorkspaceDeckEntryMounted({
    isActive: active,
    hasHydratedWorkspaces,
    workspaceExists,
  });

  useEffect(() => {
    if (!shouldKeepMounted) {
      onUnmountInactive(selection);
      useWorkspaceSplitStore.getState().removeWorkspace(selection);
    }
  }, [onUnmountInactive, selection, shouldKeepMounted]);

  const sideStyle = useMemo(() => resolveSplitSideStyle(splitPlacement), [splitPlacement]);
  const isSplitSide = splitPlacement !== null;
  // Pressing into the other side makes it the route's workspace, so keyboard shortcuts, the
  // sidebar selection and the URL follow the side you are working in.
  const focusSplitSide = useCallback(() => {
    navigateToWorkspace({ serverId: selection.serverId, workspaceId: selection.workspaceId });
  }, [selection]);
  const splitSideRef = useRef<View>(null);
  usePointerDownCapture(splitSideRef, isSplitSide && !active ? focusSplitSide : null);

  if (!shouldKeepMounted) {
    return null;
  }

  return (
    <RetainedPanel
      active={active || isSplitSide}
      style={sideStyle}
      testID={`workspace-deck-entry-${selection.serverId}:${selection.workspaceId}`}
    >
      <WindowChromeRegion corners={resolveSplitSideWindowChromeCorners(splitPlacement)}>
        <View
          ref={splitSideRef}
          collapsable={false}
          style={styles.splitSideContent}
          testID={splitPlacement ? `workspace-deck-split-${splitPlacement.index}` : undefined}
        >
          <WorkspaceScreen
            serverId={selection.serverId}
            workspaceId={selection.workspaceId}
            isRouteFocused={active}
          />
        </View>
      </WindowChromeRegion>
    </RetainedPanel>
  );
}

function resolveSplitSideWindowChromeCorners(
  placement: SplitPlacement | null,
): WindowChromeCorners {
  if (!placement) return "both";
  const isFirst = placement.index === 0;
  const isLast = placement.index === placement.count - 1;
  if (isFirst && isLast) return "both";
  if (isFirst) return "top-left";
  if (isLast) return "top-right";
  return "none";
}

const styles = StyleSheet.create({
  deck: {
    flex: 1,
  },
  splitSide: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  splitSideContent: {
    flex: 1,
  },
  splitDivider: {
    position: "absolute",
    top: 0,
    bottom: 0,
    flexDirection: "row",
    zIndex: 10,
  },
});
