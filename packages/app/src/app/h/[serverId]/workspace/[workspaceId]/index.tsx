import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useIsFocused, useNavigation } from "expo-router/react-navigation";
import { StyleSheet, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { RetainedPanel } from "@/components/retained-panel";
import { useHostRouteServerId } from "@/navigation/host-route-context";
import { ShellLayoutFreezeBoundary } from "@/shell-layout/provider";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { WorkspaceScreen } from "@/screens/workspace/workspace-screen";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  areWorkspaceSelectionsEqual,
  getNextWorkspaceDeckExpirationDelay,
  orderWorkspaceSelectionsForStableRender,
  reconcileRetainedWorkspaceSelections,
  type RetainedWorkspaceSelection,
  resolveWorkspaceDeckEntries,
  shouldKeepWorkspaceDeckEntryMounted,
} from "@/screens/workspace/workspace-deck-retention";
import {
  resolveWorkspaceDeckSlots,
  type WorkspaceDeckSlots,
} from "@/screens/workspace/workspace-deck-slots";
import {
  decodeWorkspaceIdFromPathSegment,
  parseWorkspaceOpenIntent,
  type WorkspaceOpenIntent,
} from "@/utils/host-routes";
import { parseWorkspaceRef, type WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceScreenModels, type WorkspaceScreenModel } from "@/workspace/screen-model";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit,
} from "@/utils/host-route-browser";
import { prepareWorkspaceTab } from "@/utils/prepare-workspace-tab";
import { isWeb } from "@/constants/platform";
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
  const routeServerId = useHostRouteServerId();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{
    workspaceId?: string | string[];
    open?: string | string[];
  }>();

  const routeWorkspace = useMemo(() => {
    const rawWorkspaceId = getParamValue(params.workspaceId);
    const workspaceId = rawWorkspaceId ? decodeWorkspaceIdFromPathSegment(rawWorkspaceId) : null;
    if (!routeServerId || !workspaceId) return null;
    return parseWorkspaceRef({ serverId: routeServerId, workspaceId });
  }, [routeServerId, params.workspaceId]);

  const activeWorkspace = isRouteFocused ? routeWorkspace : null;
  const openValue = getParamValue(params.open);
  // A restored workspace with no open chat has nothing else demanding its host's directory on a
  // phone, where the sidebar only demands while its panel is active. Without demand the deck
  // waits on workspace hydration that never starts.
  useDirectoryDemand(activeWorkspace?.serverId);
  useEffect(() => {
    if (!activeWorkspace) {
      return;
    }
    stripHostWorkspaceRouteEchoSearchFromBrowserUrlAfterCommit();
  }, [activeWorkspace]);

  // Consumes ?open= strictly against the matched routeWorkspace in the same render as params.open,
  // eliminating any cross-workspace race when switching WS1 -> WS2?open=...
  useLayoutEffect(() => {
    if (!openValue || !routeWorkspace || !isRouteFocused) return;
    const openIntent = parseWorkspaceOpenIntent(openValue);
    if (openIntent) {
      prepareWorkspaceTab(
        {
          serverId: routeWorkspace.serverId,
          workspaceId: routeWorkspace.workspaceId,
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
  }, [navigation, openValue, routeWorkspace, isRouteFocused]);

  const [deckSlots] = useState(resolveWorkspaceDeckSlots);

  return <WorkspaceDeck activeSelection={activeWorkspace} slots={deckSlots} />;
}

function WorkspaceDeck({
  activeSelection,
  slots,
}: {
  activeSelection: WorkspaceRef | null;
  slots: WorkspaceDeckSlots;
}) {
  // The compiler caches render-time Date.now() without this directive.
  "use no memo";

  const models = useWorkspaceScreenModels(activeSelection);
  const activeSelectionKey = activeSelection?.key ?? null;
  const [retentionState, setRetentionState] = useState(() => ({
    activeKey: activeSelectionKey,
    maxMountedWorkspaces: slots.maxMountedWorkspaces,
    entries: activeSelection
      ? ([{ selection: activeSelection, inactiveSince: null }] as RetainedWorkspaceSelection[])
      : ([] as RetainedWorkspaceSelection[]),
  }));

  const reconciliationNow = Date.now();
  let currentRetainedSelections = retentionState.entries;
  if (
    retentionState.activeKey !== activeSelectionKey ||
    retentionState.maxMountedWorkspaces !== slots.maxMountedWorkspaces
  ) {
    currentRetainedSelections = reconcileRetainedWorkspaceSelections({
      currentEntries: retentionState.entries,
      activeSelection,
      now: reconciliationNow,
      maxMountedWorkspaces: slots.maxMountedWorkspaces,
    });
    setRetentionState({
      activeKey: activeSelectionKey,
      maxMountedWorkspaces: slots.maxMountedWorkspaces,
      entries: currentRetainedSelections,
    });
  }

  const unmountWorkspaceSelection = useCallback((selection: WorkspaceRef) => {
    setRetentionState((current) => ({
      ...current,
      entries: current.entries.filter(
        (entry) => !areWorkspaceSelectionsEqual(entry.selection, selection),
      ),
    }));
  }, []);

  const renderedSelections = useMemo(
    () =>
      orderWorkspaceSelectionsForStableRender(
        currentRetainedSelections.map((entry) => entry.selection),
      ),
    [currentRetainedSelections],
  );
  const renderedEntries = useMemo(
    () => resolveWorkspaceDeckEntries({ selections: renderedSelections, activeSelection }),
    [activeSelection, renderedSelections],
  );

  useLayoutEffect(() => {
    models.retain(new Set(currentRetainedSelections.map((entry) => entry.selection.key)));
  }, [currentRetainedSelections, models]);

  useEffect(() => {
    const expirationDelay = getNextWorkspaceDeckExpirationDelay({
      entries: currentRetainedSelections,
      activeSelection,
      now: reconciliationNow,
    });
    if (expirationDelay === null) {
      return;
    }
    const timeout = setTimeout(() => {
      setRetentionState((current) => ({
        ...current,
        entries: reconcileRetainedWorkspaceSelections({
          currentEntries: current.entries,
          activeSelection,
          now: Date.now(),
          maxMountedWorkspaces: slots.maxMountedWorkspaces,
        }),
      }));
    }, expirationDelay + 1);
    return () => clearTimeout(timeout);
  }, [activeSelection, currentRetainedSelections, reconciliationNow, slots]);

  return (
    <RenderProfile id="WorkspaceDeck">
      <View style={styles.deck}>
        {renderedEntries.map(({ selection: workspace, active }) => {
          return (
            <WorkspaceDeckEntry
              key={slots.deckSlotKey(workspace)}
              workspace={workspace}
              model={models.get(workspace)}
              active={active}
              onUnmountInactive={unmountWorkspaceSelection}
            />
          );
        })}
      </View>
    </RenderProfile>
  );
}

function WorkspaceDeckEntry({
  workspace,
  model,
  active,
  onUnmountInactive,
}: {
  workspace: WorkspaceRef;
  model: WorkspaceScreenModel;
  active: boolean;
  onUnmountInactive: (selection: WorkspaceRef) => void;
}) {
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(workspace.serverId);
  const workspaceExists = useWorkspaceExists(workspace.serverId, workspace.workspaceId);
  const shouldKeepMounted = shouldKeepWorkspaceDeckEntryMounted({
    isActive: active,
    hasHydratedWorkspaces,
    workspaceExists,
  });

  useEffect(() => {
    if (!shouldKeepMounted) {
      onUnmountInactive(workspace);
    }
  }, [onUnmountInactive, workspace, shouldKeepMounted]);

  const workspaceScreen = useMemo(
    () => <WorkspaceScreen workspace={workspace} model={model} isFocused={active} />,
    [active, model, workspace],
  );

  if (!shouldKeepMounted) {
    return null;
  }

  return (
    <RetainedPanel
      active={active}
      testID={`workspace-deck-entry-${workspace.serverId}:${workspace.workspaceId}`}
    >
      <ShellLayoutFreezeBoundary frozen={!active}>{workspaceScreen}</ShellLayoutFreezeBoundary>
    </RetainedPanel>
  );
}

const styles = StyleSheet.create({
  deck: {
    flex: 1,
  },
});
