import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "./adaptive-workspace-chrome";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { useHostFeature } from "@/runtime/host-features";
import {
  AssistantFileLinkResolverProvider,
  createInlinePathOpener,
  type AssistantFileLinkResolverProviderProps,
  type InlinePathTarget,
} from "@/assistant-file-links";
import { useFileExplorerActions } from "@/hooks/use-file-explorer-actions";
import { useWorkspaceFileActions } from "@/workspace/file-actions";
import { useWindowLayout, resolveWorkspaceActionPlacement } from "@/window-layout";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { ExplorerSidebarDock } from "@/screens/workspace/explorer-sidebar";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { ExplorerFrame } from "./explorer-sidebar/frame";
import { WorkspaceTabDragScope } from "@/components/workspace-tab-drag-scope";
import {
  WorkspaceComposerEditingSessionsProvider,
  useComposerTabFullscreen,
} from "@/composer/editing-session";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useIsFocused } from "expo-router/react-navigation";
import { BackHandler, Text, View, type LayoutChangeEvent, type ViewProps } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter, type Href } from "expo-router";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { ScreenHeader } from "@/components/headers/screen-header";
import { MenuHeader } from "@/components/headers/menu-header";
import { resolveWorkspaceLayoutMode } from "@/shell-layout/layout-mode";
import {
  useCenterChromeLayout,
  useLeadingRegionLayout,
  useTrailingRegionLayout,
} from "@/shell-layout/provider";
import { supportsStreamTopOverlay } from "@/agent-stream/top-overlay";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import {
  CompactWorkspaceHeader,
  MobileWorkspaceTabSwitcher,
} from "@/screens/workspace/compact-workspace-header";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import { ScreenTitle } from "@/components/headers/screen-title";
import {
  FloatingPanelPortalHost,
  FloatingPanelPortalHostNameProvider,
} from "@/components/ui/floating-panel-portal";
import { SplitContainer } from "@/components/split-container";
import { RetainedPanel } from "@/components/retained-panel";
import { WorkspaceActions } from "@/git/workspace-actions";
import { WorkspaceOpenInEditorButton } from "@/workspace/open-in-editor/button";
import { WorkspaceScriptsButton, useWorkspaceScriptActions } from "@/screens/workspace/scripts";
import { canManageWorkspaceLaunches } from "@/screens/workspace/workspace-launches-capability";
import { ImportSessionSheet } from "@/components/import-session-sheet";
import { useNavigateToImportedAgent } from "@/hooks/use-import-session";
import { useToast } from "@/contexts/toast-context";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { selectIsAgentListOpen, usePanelStore } from "@/stores/panel-store";
import { toggleDesktopSidebarsWithCheckoutIntent } from "@/utils/desktop-sidebar-toggle";
import {
  isExplorerSidebarOpen,
  openExplorerSidebarView,
  toggleExplorerSidebar,
  useIsExplorerSidebarOpen,
} from "@/workspace-tabs/explorer-sidebar";
import {
  openPreferredWorkspacePreview,
  openPreferredWorkspaceTarget,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import { openWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
import { traceInstant } from "@/performance/native-trace";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  collectAllTabs,
  DEFAULT_PANE_ID,
  findPaneById,
  getFocusedBrowserId,
  FOCUSED_PANE_PLACEMENT,
  selectExplorerSidebarPaneId,
  selectPaneFocusSuspended,
  type WorkspaceLayout,
  type SheetTab,
  type WorkspaceTabPlacement,
  useWorkspaceLayoutStore,
  usePendingWorkspaceOpen,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import {
  buildWorkspaceTabPersistenceKey,
  type WorkspaceTab,
  type WorkspaceTabTarget,
} from "@/workspace-tabs/model";
import { useSettings } from "@/hooks/use-settings";
import { type ActionDeclined, type ActionInvocation, useActionHandler } from "@/actions";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import { normalizeWorkspaceTabTarget, workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import { useVisibleAgentIds } from "./visible-agent-ids";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHostRuntimeSnapshot,
  useHosts,
} from "@/runtime/host-runtime";
import { prefetchProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import {
  shouldSeedWorkspaceSetupTab,
  shouldShowWorkspaceSetup,
  useWorkspaceSetupStore,
} from "@/stores/workspace-setup-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import type { CheckoutStatusPayload } from "@/git/use-status-query";
import { useWorkspaceArchiveUndoRunning } from "@/workspace/archive-undo";
import { useStableEvent } from "@/hooks/use-stable-event";
import { createWorkspaceBrowser, getBrowserRecord } from "@/desktop/browser/store";
import { getDesktopHost } from "@/desktop/host";
import { buildProviderCommand } from "@/utils/provider-command-templates";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { generateDraftId } from "@/stores/draft-keys";
import { resolveWorkspaceRouteId } from "@/utils/workspace-identity";
import { useOpenAgentTabLabels } from "@/subagents/use-open-agent-tab-labels";
import { WorkspaceTabPresentationResolver } from "@/screens/workspace/workspace-tab-presentation";
import {
  useWorkspaceTabRename,
  WorkspaceTabRenameModal,
} from "@/screens/workspace/use-workspace-tab-rename";
import {
  WorkspaceDesktopTabsRow,
  useWorkspaceNewTabKeyboardAction,
  type WorkspaceDesktopTabRowItem,
} from "@/screens/workspace/workspace-desktop-tabs-row";
import { useDesktopBrowserNewTabRequests } from "@/desktop/browser/new-tab-requests";
import {
  SwitchDestinationProvider,
  useScopedSwitchDestination,
  useSwitchDestinationReport,
  useWorkspaceSwitchDestination,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useWorkspaceExplorerControls } from "@/screens/workspace/workspace-explorer-toggle";
import {
  resolveWorkspaceHeaderRenderState,
  type WorkspaceHeaderCheckoutState,
} from "@/screens/workspace/workspace-header-source";
import {
  resolveWorkspaceRouteState,
  type WorkspaceRouteState,
} from "@/screens/workspace/workspace-route-state";
import {
  canSyncVisibleAgents,
  usePostUnarchiveWorkspaceRouteState,
} from "@/screens/workspace/use-post-unarchive-handoff";
import {
  type PostUnarchiveRevealHolds,
  PostUnarchiveRevealHoldsProvider,
} from "@/screens/workspace/post-unarchive-reveal-holds";
import {
  renderWorkspaceRouteGate,
  WorkspaceLoading,
} from "@/screens/workspace/workspace-route-state-views";
import { HostRefusalHeaderButton } from "@/hosts/host-refusal-sheet";
import { useActiveRefusalHost } from "@/hosts/host-refusal-sheet-state";
import { useArchivedWorkspace, type ArchivedWorkspaceLookup } from "@/archived-workspaces";
import { useWorkspaceRecovery } from "@/workspace-recovery/use-workspace-recovery";
import type { WorkspaceRecoveryModel } from "@/workspace-recovery/model";
import {
  buildWorkspaceTabSnapshot,
  createWorkspaceAgentVisibilitySelector,
  workspaceAgentVisibilityEqual,
} from "@/workspace-tabs/agent-visibility";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  buildWorkspacePaneContentModel,
  WorkspacePaneContent,
  type WorkspacePaneContentModel,
} from "@/screens/workspace/workspace-pane-content";
import { useMountedTabSet } from "@/screens/workspace/use-mounted-tab-set";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { SheetPaneHostProvider, type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { SheetTabs } from "@/screens/workspace/sheet-tabs";
import type { PaneHost } from "@/panels/panel-manifest";
import { WorkspaceFocusProvider } from "@/workspace/focus";
import { DiffDocumentWorkspaceCacheProvider } from "@/git/diff-document/workspace-cache";
import type { NewTabSelection } from "@/workspace-tabs/new-tab";
import {
  NewTabLauncherProvider,
  type NewTabLauncher,
  type WorkspaceTabLaunchDestination,
} from "@/workspace-tabs/launcher";
import type { TerminalTabDestination } from "@/screens/workspace/terminals/use-workspace-terminals";
import {
  closeWorkspacePane,
  closeWorkspaceTab,
  closeWorkspaceTabs,
  reopenClosedWorkspaceTab,
  useCanReopenClosedWorkspaceTab,
  useClosingWorkspaceTabIds,
  type BulkCloseScope,
} from "@/workspace-tabs/close";
import { useModifiedPanelTabIds } from "@/panels/panel-instance-attributes";
import { findAdjacentPane } from "@/utils/split-navigation";
import { useRegisterAppShellToastChrome } from "@/components/toast-host";
import { BAR_HEIGHT, supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { getIsElectron, isNative, isWeb } from "@/constants/platform";
import { buildHostRootRoute, buildSettingsHostRoute } from "@/utils/host-routes";
import { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import {
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobile,
} from "@/screens/workspace/workspace-header-menu";
import { PluginHeaderButtons } from "@/plugins";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
  type OpenFileDisposition,
  type WorkspaceFileLocation,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceCheckoutStatus } from "@/screens/workspace/use-workspace-checkout-status";
import { useWorkspacePullRequestDiscovery } from "@/panels/pull-request";

const NO_SHEETS: readonly SheetTab[] = [];
const WORKSPACE_FLOATING_PANEL_PORTAL_HOST_PREFIX = "workspace-floating-panels";
const EMPTY_UI_TABS: WorkspaceTab[] = [];
const EMPTY_WORKSPACE_SCRIPTS: WorkspaceDescriptor["scripts"] = [];
const EMPTY_WORKSPACE_LAUNCHES: NonNullable<WorkspaceDescriptor["launches"]> = [];
const EMPTY_PINNED_AGENT_IDS = new Set<string>();
const EMPTY_SET = new Set<string>();

function getWorkspaceSetupStatus(workspace: WorkspaceDescriptor | null | undefined) {
  return workspace?.setupStatus ?? null;
}

function getWorkspaceScripts(
  workspaceDescriptor: WorkspaceDescriptor | null | undefined,
): WorkspaceDescriptor["scripts"] {
  return workspaceDescriptor?.scripts ?? EMPTY_WORKSPACE_SCRIPTS;
}

function getWorkspaceLaunches(
  workspaceDescriptor: WorkspaceDescriptor | null | undefined,
): NonNullable<WorkspaceDescriptor["launches"]> {
  return workspaceDescriptor?.launches ?? EMPTY_WORKSPACE_LAUNCHES;
}

interface WorkspaceFileLocationFields {
  path: string | null;
  lineStart?: number;
  lineEnd?: number;
}

function getWorkspaceFileLocationFields(
  tab: WorkspaceTabDescriptor | null,
): WorkspaceFileLocationFields {
  const target = tab?.target;
  if (target?.kind !== "file") {
    return { path: null };
  }
  return { path: target.path, lineStart: target.lineStart, lineEnd: target.lineEnd };
}

function buildWorkspaceFileLocation(
  fields: WorkspaceFileLocationFields,
): WorkspaceFileLocation | null {
  if (fields.path === null) {
    return null;
  }
  return { path: fields.path, lineStart: fields.lineStart, lineEnd: fields.lineEnd };
}

interface WorkspaceScreenProps {
  serverId: string;
  workspaceId: string;
  isRouteFocused?: boolean;
}

type WorkspaceScreenContentProps = WorkspaceScreenProps & {
  isRouteFocused: boolean;
};

function trimNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function useSyncWorkspaceActiveBrowser(input: {
  workspaceLayout: WorkspaceLayout | null;
  isRouteFocused: boolean;
  serverId: string;
  workspaceId: string;
}) {
  const focusedBrowserId = useMemo(
    () => getFocusedBrowserId(input.workspaceLayout),
    [input.workspaceLayout],
  );

  useEffect(() => {
    if (!getIsElectron() || !input.serverId || !input.workspaceId) {
      return;
    }
    void getDesktopHost()?.browser?.setWorkspaceActiveBrowser?.({
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      browserId: focusedBrowserId,
    });
  }, [focusedBrowserId, input.serverId, input.workspaceId]);
}

function WorkspaceDocumentTitleEffect({
  label,
  titleState,
}: {
  label: string;
  titleState: "ready" | "loading";
}) {
  const { t } = useTranslation();
  useEffect(() => {
    if (isNative || typeof document === "undefined") {
      return;
    }
    const resolvedLabel = label.trim();
    document.title =
      titleState === "loading"
        ? t("workspace.tabs.loading")
        : resolvedLabel || t("workspace.tabs.fallback.workspace");
  }, [label, titleState, t]);

  return null;
}

const SWITCH_NON_CHAT_USABLE: FirstContent = { kind: "usable", view: "other" };
const SWITCH_ERROR_USABLE: FirstContent = { kind: "usable", view: "error" };
const SWITCH_EMPTY_USABLE: FirstContent = { kind: "usable", view: "empty" };
const SWITCH_RECOVERY_USABLE: FirstContent = { kind: "usable", view: "recovery" };

function resolveWorkspaceGateSwitchReport(
  hasGate: boolean,
  routeStateKind: WorkspaceRouteState["kind"],
): FirstContent | null {
  if (!hasGate || routeStateKind === "loading") return null;
  if (routeStateKind === "unreachable" || routeStateKind === "recoveryInspectionFailed") {
    return SWITCH_ERROR_USABLE;
  }
  return SWITCH_RECOVERY_USABLE;
}

function resolveWorkspaceContentFallbackSwitchReport(input: {
  hasGate: boolean;
  isMissingWorkspaceDirectory: boolean;
  hasActiveTab: boolean;
  hasHydratedLayout: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
}): FirstContent | null {
  if (input.hasGate) return null;
  if (input.isMissingWorkspaceDirectory) return SWITCH_ERROR_USABLE;
  if (
    !input.hasActiveTab &&
    input.hasHydratedLayout &&
    input.hasHydratedAgents &&
    input.hasLoadedTerminals
  ) {
    return SWITCH_EMPTY_USABLE;
  }
  return null;
}

function useWorkspaceSwitchContentScopes(input: {
  workspaceSwitchDestination: SwitchDestination | null;
  hasGate: boolean;
  routeStateKind: WorkspaceRouteState["kind"];
  isMissingWorkspaceDirectory: boolean;
  activeTabDescriptor: WorkspaceTabDescriptor | null;
  hasHydratedLayout: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
}) {
  const contentSwitchDestination = input.hasGate ? null : input.workspaceSwitchDestination;
  const activeTabSwitchScopeKey = input.activeTabDescriptor
    ? `${input.activeTabDescriptor.tabId}:${JSON.stringify(input.activeTabDescriptor.target)}`
    : null;
  const scopedActiveTabSwitchDestination = useScopedSwitchDestination(
    contentSwitchDestination,
    activeTabSwitchScopeKey,
  );
  const gateSwitchReport = resolveWorkspaceGateSwitchReport(input.hasGate, input.routeStateKind);
  useSwitchDestinationReport(input.workspaceSwitchDestination, gateSwitchReport);

  const contentFallbackSwitchReport = resolveWorkspaceContentFallbackSwitchReport({
    hasGate: input.hasGate,
    isMissingWorkspaceDirectory: input.isMissingWorkspaceDirectory,
    hasActiveTab: input.activeTabDescriptor !== null,
    hasHydratedLayout: input.hasHydratedLayout,
    hasHydratedAgents: input.hasHydratedAgents,
    hasLoadedTerminals: input.hasLoadedTerminals,
  });
  useSwitchDestinationReport(contentSwitchDestination, contentFallbackSwitchReport);
  return { contentSwitchDestination, scopedActiveTabSwitchDestination };
}

function useWorkspaceRootSwitchLayout(input: {
  destination: SwitchDestination | null;
  isRouteFocused: boolean;
}) {
  const { destination, isRouteFocused } = input;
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
  return handleLayout;
}

interface MobileMountedTabSlotProps {
  tabDescriptor: WorkspaceTabDescriptor;
  isVisible: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  paneId: string | null;
  onFocusPane: (paneId: string) => void;
  buildPaneContentModel: (input: {
    paneId: string | null;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  switchDestination: SwitchDestination | null;
}

const MobileMountedTabSlot = memo(function MobileMountedTabSlot({
  tabDescriptor,
  isVisible,
  isWorkspaceFocused,
  isPaneFocused,
  paneId,
  onFocusPane,
  buildPaneContentModel,
  switchDestination,
}: MobileMountedTabSlotProps) {
  const isConversationTab =
    tabDescriptor.target.kind === "agent" || tabDescriptor.target.kind === "draft";
  useSwitchDestinationReport(
    isConversationTab ? null : switchDestination,
    isConversationTab ? null : SWITCH_NON_CHAT_USABLE,
  );
  const content = useMemo(
    () =>
      buildPaneContentModel({
        paneId,
        tab: tabDescriptor,
      }),
    [buildPaneContentModel, paneId, tabDescriptor],
  );
  const handleTouch = useCallback(() => {
    if (paneId) onFocusPane(paneId);
    return false;
  }, [onFocusPane, paneId]);

  return (
    <RenderProfile id={`MobileMountedTabSlot:${tabDescriptor.kind}:${tabDescriptor.tabId}`}>
      <RetainedPanel active={isVisible} style={styles.mobileMountedTabSlot}>
        <View style={styles.mobileMountedTabSlot} onStartShouldSetResponderCapture={handleTouch}>
          <SwitchDestinationProvider value={isConversationTab ? switchDestination : null}>
            <WorkspacePaneContent
              content={content}
              isWorkspaceFocused={isWorkspaceFocused}
              isPaneFocused={isPaneFocused}
            />
          </SwitchDestinationProvider>
        </View>
      </RetainedPanel>
    </RenderProfile>
  );
});

function useStableTabDescriptorMap(tabDescriptors: WorkspaceTabDescriptor[]) {
  const cacheRef = useRef(new Map<string, WorkspaceTabDescriptor>());
  const tabDescriptorMap = useMemo(() => {
    const next = new Map<string, WorkspaceTabDescriptor>();
    for (const tabDescriptor of tabDescriptors) {
      const cachedDescriptor = cacheRef.current.get(tabDescriptor.tabId);
      if (
        cachedDescriptor &&
        cachedDescriptor.key === tabDescriptor.key &&
        cachedDescriptor.kind === tabDescriptor.kind &&
        cachedDescriptor.state === tabDescriptor.state &&
        workspaceTabTargetsEqual(cachedDescriptor.target, tabDescriptor.target)
      ) {
        next.set(tabDescriptor.tabId, cachedDescriptor);
        continue;
      }
      next.set(tabDescriptor.tabId, tabDescriptor);
    }
    return next;
  }, [tabDescriptors]);
  useEffect(() => {
    cacheRef.current = tabDescriptorMap;
  }, [tabDescriptorMap]);

  return tabDescriptorMap;
}

export const WorkspaceScreen = memo(function WorkspaceScreen({
  serverId,
  workspaceId,
  isRouteFocused,
}: WorkspaceScreenProps) {
  // Every reader of the panel registry renders inside the workspace screen, so it registers the
  // panels before any of them renders. A reader importing the registration instead would import
  // every panel, and the panels render readers.
  ensurePanelsRegistered();
  const navigationFocused = useIsFocused();
  useEffect(() => {
    traceInstant("paseo.workspace.mount", { serverId, workspaceId });
    return () => {
      traceInstant("paseo.workspace.unmount", { serverId, workspaceId });
    };
  }, [serverId, workspaceId]);
  return (
    <WorkspaceScreenContent
      serverId={serverId}
      workspaceId={workspaceId}
      isRouteFocused={isRouteFocused ?? navigationFocused}
    />
  );
});

interface WorkspaceHeaderTitleBarProps {
  isLoading: boolean;
  title: string;
  subtitle: string | null;
  isSubtitleDistinct: boolean;
  currentBranchName: string | null;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  showWorkspaceSetup: boolean;
  importAgentDisabled: boolean;
  copyPathDisabled: boolean;
  onOpenImportSheet: () => void;
  onCopyWorkspacePath: () => void;
  onCopyBranchName: () => void;
  onOpenSetupTab: () => void;
}

function WorkspaceHeaderTitleBar({
  isLoading,
  title,
  subtitle,
  isSubtitleDistinct,
  currentBranchName,
  normalizedServerId,
  normalizedWorkspaceId,
  showWorkspaceSetup,
  importAgentDisabled,
  copyPathDisabled,
  onOpenImportSheet,
  onCopyWorkspacePath,
  onCopyBranchName,
  onOpenSetupTab,
}: WorkspaceHeaderTitleBarProps) {
  const isCompact = useIsCompactFormFactor();
  const actionsInBar = resolveWorkspaceActionPlacement(useWindowLayout()) === "vertical-bar";
  const titleTextGroupStyle = [
    styles.headerTitleTextGroup,
    isCompact ? styles.headerTitleTextGroupCompact : styles.headerTitleTextGroupWide,
  ];
  return (
    <View
      style={[
        styles.headerTitleContainer,
        isCompact ? styles.headerTitleContainerCompact : styles.headerTitleContainerWide,
      ]}
    >
      {isLoading ? (
        <View style={titleTextGroupStyle}>
          <View style={styles.headerTitleSkeleton} />
        </View>
      ) : (
        <View style={titleTextGroupStyle}>
          <ScreenTitle testID="workspace-header-title">{title}</ScreenTitle>
          <WorkspaceHeaderProjectRow
            subtitle={subtitle}
            isSubtitleDistinct={isSubtitleDistinct}
            serverId={normalizedServerId}
          />
        </View>
      )}
      {actionsInBar ? null : (
        <View
          style={[
            styles.compactHeaderMenuCluster,
            isCompact
              ? styles.compactHeaderMenuClusterCompact
              : styles.compactHeaderMenuClusterWide,
          ]}
        >
          <WorkspaceHeaderMenuDesktop
            normalizedServerId={normalizedServerId}
            normalizedWorkspaceId={normalizedWorkspaceId}
            currentBranchName={currentBranchName}
            showWorkspaceSetup={showWorkspaceSetup}
            importAgentDisabled={importAgentDisabled}
            copyPathDisabled={copyPathDisabled}
            onOpenImportSheet={onOpenImportSheet}
            onCopyWorkspacePath={onCopyWorkspacePath}
            onCopyBranchName={onCopyBranchName}
            onOpenSetupTab={onOpenSetupTab}
          />
        </View>
      )}
    </View>
  );
}

type PaneDirection = "left" | "right" | "up" | "down";

const DECLINED: ActionDeclined = { handled: false };

type WorkspacePanelTarget = "changes" | "files" | "pull-request";
type WorkspacePanelPlacement = "supporting" | "side-pane" | "focused-pane";

const PANEL_OPEN_ACTIONS: Readonly<
  Partial<Record<string, { target: WorkspacePanelTarget; placement: WorkspacePanelPlacement }>>
> = {
  "paseo/workspace.tab.open.changes": { target: "changes", placement: "supporting" },
  "paseo/workspace.tab.open.files": { target: "files", placement: "supporting" },
  "paseo/workspace.tab.open.pull-request": { target: "pull-request", placement: "supporting" },
  "paseo/workspace.tab.open.pull-request.side-pane": {
    target: "pull-request",
    placement: "side-pane",
  },
  "paseo/workspace.tab.open.pull-request.focused-pane": {
    target: "pull-request",
    placement: "focused-pane",
  },
};

function parsePaneDirection(actionId: string): PaneDirection | null {
  const direction = actionId.split(".").pop();
  if (direction === "left" || direction === "right" || direction === "up" || direction === "down") {
    return direction;
  }
  return null;
}

interface RenderWorkspaceContentInput {
  isMissingWorkspaceDirectory: boolean;
  activeTabDescriptor: WorkspaceTabDescriptor | null;
  hasHydratedWorkspaceLayoutStore: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
  mountedFocusedPaneTabIds: string[];
  focusedPaneTabDescriptorMap: Map<string, WorkspaceTabDescriptor>;
  isRouteFocused: boolean;
  focusedPaneId: string | null;
  paneFocusSuspended: boolean;
  onFocusPane: (paneId: string) => void;
  buildMobilePaneContentModel: (input: {
    paneId: string | null;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  contentSwitchDestination: SwitchDestination | null;
  activeTabSwitchDestination: SwitchDestination | null;
}

function renderWorkspaceContent(input: RenderWorkspaceContentInput): React.ReactNode {
  const {
    isMissingWorkspaceDirectory,
    activeTabDescriptor,
    hasHydratedWorkspaceLayoutStore,
    hasHydratedAgents,
    hasLoadedTerminals,
    mountedFocusedPaneTabIds,
    focusedPaneTabDescriptorMap,
    isRouteFocused,
    focusedPaneId,
    paneFocusSuspended,
    onFocusPane,
    buildMobilePaneContentModel,
    contentSwitchDestination,
    activeTabSwitchDestination,
  } = input;

  if (isMissingWorkspaceDirectory) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          Workspace directory is missing. Reload workspace data before opening tabs.
        </Text>
      </View>
    );
  }
  // The saved tabs come from local storage. Without them, the tabs wait on the host's agents
  // and terminals.
  if (!activeTabDescriptor && !hasHydratedWorkspaceLayoutStore) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="cache" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTabDescriptor && (!hasHydratedAgents || !hasLoadedTerminals)) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="workspace" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTabDescriptor) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          No tabs are available yet. Use New tab to create an agent or terminal.
        </Text>
      </View>
    );
  }
  return mountedFocusedPaneTabIds.map((tabId) => {
    const tabDescriptor = focusedPaneTabDescriptorMap.get(tabId);
    if (!tabDescriptor) {
      return null;
    }
    const isActiveTab = isRouteFocused && tabId === activeTabDescriptor.tabId;
    return (
      <MobileMountedTabSlot
        key={tabId}
        tabDescriptor={tabDescriptor}
        isVisible={isActiveTab}
        isWorkspaceFocused={isRouteFocused}
        isPaneFocused={!paneFocusSuspended && tabId === activeTabDescriptor.tabId}
        paneId={focusedPaneId}
        onFocusPane={onFocusPane}
        buildPaneContentModel={buildMobilePaneContentModel}
        switchDestination={isActiveTab ? activeTabSwitchDestination : null}
      />
    );
  });
}

interface WorkspaceHeaderFields {
  isWorkspaceHeaderLoading: boolean;
  workspaceHeaderTitle: string;
  workspaceHeaderSubtitle: string | null;
  isWorkspaceHeaderSubtitleDistinct: boolean;
  isGitCheckout: boolean;
  currentBranchName: string | null;
}

function buildWorkspaceHeaderCheckoutState(input: {
  isCheckoutStatusLoading: boolean;
  isError: boolean;
  data: CheckoutStatusPayload | undefined;
}): WorkspaceHeaderCheckoutState {
  if (input.isCheckoutStatusLoading) {
    return { kind: "pending" };
  }
  if (input.isError || !input.data) {
    return { kind: "error" };
  }
  return {
    kind: "ready",
    checkout: {
      isGit: input.data.isGit,
      currentBranch: input.data.currentBranch,
    },
  };
}

function deriveWorkspaceHeaderFields(input: {
  workspace: WorkspaceDescriptor | null;
  checkoutState: WorkspaceHeaderCheckoutState;
}): WorkspaceHeaderFields {
  const renderState = resolveWorkspaceHeaderRenderState(input);
  if (renderState.kind !== "ready") {
    return {
      isWorkspaceHeaderLoading: true,
      workspaceHeaderTitle: "",
      workspaceHeaderSubtitle: null,
      isWorkspaceHeaderSubtitleDistinct: false,
      isGitCheckout: false,
      currentBranchName: null,
    };
  }
  return {
    isWorkspaceHeaderLoading: false,
    workspaceHeaderTitle: renderState.title,
    workspaceHeaderSubtitle: renderState.subtitle,
    isWorkspaceHeaderSubtitleDistinct: renderState.isSubtitleDistinct,
    isGitCheckout: renderState.isGitCheckout,
    currentBranchName: renderState.currentBranchName,
  };
}

function getHostDisplayName(host: { label?: string | null } | null, fallback: string): string {
  const trimmed = host?.label?.trim();
  return trimmed ? trimmed : fallback;
}

function useWorkspaceRouteActions(normalizedServerId: string): {
  handleRetryHost: () => void;
  handleManageHost: () => void;
  handleDismissMissingWorkspace: () => void;
} {
  const router = useRouter();
  const handleRetryHost = useCallback(() => {
    if (!normalizedServerId) {
      return;
    }
    void getHostRuntimeStore().runProbeCycleNow(normalizedServerId, { clearRefusals: true });
  }, [normalizedServerId]);
  const handleManageHost = useCallback(() => {
    if (!normalizedServerId) {
      return;
    }
    router.push(buildSettingsHostRoute(normalizedServerId) as Href);
  }, [normalizedServerId, router]);
  const handleDismissMissingWorkspace = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    if (normalizedServerId) {
      router.replace(buildHostRootRoute(normalizedServerId) as Href);
      return;
    }
    router.replace("/" as Href);
  }, [normalizedServerId, router]);

  return {
    handleRetryHost,
    handleManageHost,
    handleDismissMissingWorkspace,
  };
}

function useWorkspaceHostName(serverId: string): string {
  const hosts = useHosts();
  const host = useMemo(
    () => hosts.find((entry) => entry.serverId === serverId) ?? null,
    [hosts, serverId],
  );
  return useMemo(() => getHostDisplayName(host, serverId), [host, serverId]);
}

function useResolvedWorkspaceRouteState(input: {
  serverId: string;
  hostName: string;
  workspace: WorkspaceDescriptor | null;
  hasHydratedWorkspaces: boolean;
  recovery: WorkspaceRecoveryModel;
  isLookingUpArchive: boolean;
}): WorkspaceRouteState {
  const hostSnapshot = useHostRuntimeSnapshot(input.serverId);
  const hasRestoredCachedDirectory = useSessionStore(
    (state) => state.sessions[input.serverId]?.hasRestoredCachedDirectory ?? false,
  );
  return useMemo(
    () =>
      resolveWorkspaceRouteState({
        hostName: input.hostName,
        connectionStatus: hostSnapshot?.connectionStatus ?? "connecting",
        lastError: hostSnapshot?.lastError ?? null,
        helloRejection: hostSnapshot?.helloRejection ?? null,
        workspace: input.workspace,
        hasHydratedWorkspaces: input.hasHydratedWorkspaces,
        hasRestoredCachedDirectory,
        recovery: input.recovery,
        isLookingUpArchive: input.isLookingUpArchive,
      }),
    [
      input.hostName,
      hostSnapshot?.connectionStatus,
      hostSnapshot?.lastError,
      hostSnapshot?.helloRejection,
      input.workspace,
      input.hasHydratedWorkspaces,
      hasRestoredCachedDirectory,
      input.recovery,
      input.isLookingUpArchive,
    ],
  );
}

function shouldInspectWorkspaceRecovery(input: {
  hasHydratedWorkspaces: boolean;
  workspace: WorkspaceDescriptor | null;
  pendingOpenTarget: WorkspaceTabTarget | null;
  archive: ArchivedWorkspaceLookup;
}): boolean {
  if (!input.hasHydratedWorkspaces || input.workspace !== null) return false;
  // A lookup the host failed leaves the question open, and inspection can ask it again.
  if (input.archive.workspace !== null || input.archive.failed) return true;
  return input.pendingOpenTarget?.kind === "agent";
}

function WorkspaceScreenGateFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <MenuHeader />
      <View style={styles.centerContent}>{children}</View>
    </>
  );
}

function WorkspaceContentProviders({
  children,
  workspaceKey,
  sheetPaneHost,
}: {
  children: ReactNode;
  workspaceKey: string | null;
  sheetPaneHost: SheetPaneHost | null;
}) {
  return (
    <WorkspaceFocusProvider workspaceKey={workspaceKey}>
      <DiffDocumentWorkspaceCacheProvider>
        <SheetPaneHostProvider value={sheetPaneHost}>{children}</SheetPaneHostProvider>
      </DiffDocumentWorkspaceCacheProvider>
    </WorkspaceFocusProvider>
  );
}

function WorkspacePanelSurface({
  launcher,
  children,
  tabIds,
  workspaceKey,
}: {
  workspaceKey: string;
  launcher: NewTabLauncher;
  children: ReactNode;
  tabIds: readonly string[];
}) {
  const isCompact = useIsCompactFormFactor();
  return (
    <WorkspaceComposerEditingSessionsProvider workspaceKey={workspaceKey} tabIds={tabIds}>
      <NewTabLauncherProvider value={launcher}>
        <SheetHostScope enabled={!isCompact}>
          <View style={styles.threePaneRow}>{children}</View>
        </SheetHostScope>
      </NewTabLauncherProvider>
    </WorkspaceComposerEditingSessionsProvider>
  );
}

function renderWorkspaceScreenGateShell(input: {
  gate: ReactNode;
  workspaceKey: string | null;
  switchDestination: SwitchDestination | null;
}): ReactElement | null {
  if (!input.gate) {
    return null;
  }

  return (
    <SwitchDestinationProvider value={input.switchDestination}>
      <WorkspaceFocusProvider workspaceKey={input.workspaceKey}>
        <View style={styles.container}>
          <View style={styles.threePaneRow}>
            <View style={styles.centerColumn}>
              <WorkspaceScreenGateFrame>{input.gate}</WorkspaceScreenGateFrame>
            </View>
          </View>
        </View>
      </WorkspaceFocusProvider>
    </SwitchDestinationProvider>
  );
}

function WorkspaceDocumentTitleEffectSlot({
  tab,
  serverId,
  workspaceId,
  isRouteFocused,
}: {
  tab: WorkspaceTabDescriptor | null;
  serverId: string;
  workspaceId: string;
  isRouteFocused: boolean;
}) {
  if (!isRouteFocused || !isWeb || !tab) {
    return null;
  }

  return (
    <WorkspaceTabPresentationResolver tab={tab} serverId={serverId} workspaceId={workspaceId}>
      {(presentation) => (
        <WorkspaceDocumentTitleEffect
          label={presentation.label}
          titleState={presentation.titleState}
        />
      )}
    </WorkspaceTabPresentationResolver>
  );
}

const WorkspaceToastChromeSlot = memo(function WorkspaceToastChromeSlot({
  active,
  focusMode,
}: {
  active: boolean;
  focusMode: boolean;
}) {
  const isMobile = useIsCompactFormFactor();
  const centerChrome = useCenterChromeLayout();
  const leading = useLeadingRegionLayout();
  const trailing = useTrailingRegionLayout();
  const desktopWithTabs = active && !isMobile && centerChrome.showsTabRail;
  const chrome = useMemo(
    () => ({
      topExtra: desktopWithTabs && !focusMode ? BAR_HEIGHT.pointer + 2 : 0,
      left: desktopWithTabs && leading.visible && leading.placement === "dock" ? leading.width : 0,
      right:
        desktopWithTabs && trailing.visible && trailing.placement === "dock" ? trailing.width : 0,
    }),
    [
      desktopWithTabs,
      focusMode,
      leading.placement,
      leading.visible,
      leading.width,
      trailing.placement,
      trailing.visible,
      trailing.width,
    ],
  );
  useRegisterAppShellToastChrome(desktopWithTabs, chrome);
  return null;
});

/**
 * The header floats over a conversation's timeline. A draft and the agent it creates share one
 * timeline, so their surfaces match and the timeline does not move when the tab retargets.
 */
function floatsHeaderOverContent(activeTab: WorkspaceTabDescriptor | null): boolean {
  return supportsStreamTopOverlay && (activeTab?.kind === "agent" || activeTab?.kind === "draft");
}

/** A fullscreen composer covers the compact header; the column lays out without it. */
function resolveCompactHeaderLayout(input: {
  header: ReactNode;
  activeTab: WorkspaceTabDescriptor | null;
  composerFullscreen: boolean;
}): { header: ReactNode; floating: boolean } {
  if (input.composerFullscreen) return { header: null, floating: false };
  return { header: input.header, floating: floatsHeaderOverContent(input.activeTab) };
}

function shouldShowWorkspaceScreenHeader(input: {
  isFocusModeEnabled: boolean;
  isMobile: boolean;
}): boolean {
  return !input.isFocusModeEnabled || input.isMobile;
}

/**
 * A pane the user acted inside owns the tab: it opens there, and an existing tab
 * moves there. No pane means the open has no opinion beyond the focused pane.
 */
function paneLocalPlacement(paneId: string | null | undefined): WorkspaceTabPlacement {
  return paneId ? { mode: "pane", paneId } : FOCUSED_PANE_PLACEMENT;
}

interface WorkspaceTerminalTabActionsInput {
  persistenceKey: string | null;
  openWorkspaceTabFocused: (
    workspaceKey: string,
    target: WorkspaceTabTarget,
    placement?: WorkspaceTabPlacement,
  ) => string | null;
  replaceWorkspaceTabTarget: (
    workspaceKey: string,
    tabId: string,
    target: WorkspaceTabTarget,
  ) => string | null;
  labels: {
    workspacePathUnavailable: string;
    terminalQueued: string;
  };
  toast: {
    error: (message: string) => void;
    show: (message: string) => void;
  };
}

interface WorkspaceTerminalTabActions {
  handleTerminalCreated: (input: {
    terminalId: string;
    destination: TerminalTabDestination;
  }) => void;
  handleScriptTerminalSelected: (terminalId: string) => void;
  handleWorkspacePathUnavailable: () => void;
  handleTerminalCreateQueued: () => void;
  handleTerminalCreateFailed: (reason: string) => void;
}

function useWorkspaceTerminalTabActions({
  persistenceKey,
  openWorkspaceTabFocused,
  replaceWorkspaceTabTarget,
  labels,
  toast,
}: WorkspaceTerminalTabActionsInput): WorkspaceTerminalTabActions {
  const handleTerminalCreated = useCallback(
    ({ terminalId, destination }: { terminalId: string; destination: TerminalTabDestination }) => {
      if (!persistenceKey) {
        return;
      }
      if (destination.kind === "replace") {
        replaceWorkspaceTabTarget(persistenceKey, destination.tabId, {
          kind: "terminal",
          terminalId,
        });
        return;
      }
      openWorkspaceTabFocused(
        persistenceKey,
        { kind: "terminal", terminalId },
        paneLocalPlacement(destination.paneId),
      );
    },
    [openWorkspaceTabFocused, persistenceKey, replaceWorkspaceTabTarget],
  );
  const handleScriptTerminalSelected = useCallback(
    (terminalId: string) => {
      if (!persistenceKey) {
        return;
      }
      openWorkspaceTabFocused(
        persistenceKey,
        { kind: "terminal", terminalId },
        FOCUSED_PANE_PLACEMENT,
      );
    },
    [openWorkspaceTabFocused, persistenceKey],
  );
  const handleWorkspacePathUnavailable = useCallback(() => {
    toast.error(labels.workspacePathUnavailable);
  }, [labels.workspacePathUnavailable, toast]);
  const handleTerminalCreateQueued = useCallback(() => {
    toast.show(labels.terminalQueued);
  }, [labels.terminalQueued, toast]);
  const handleTerminalCreateFailed = useCallback(
    (reason: string) => {
      toast.error(reason);
    },
    [toast],
  );

  return {
    handleTerminalCreated,
    handleScriptTerminalSelected,
    handleWorkspacePathUnavailable,
    handleTerminalCreateQueued,
    handleTerminalCreateFailed,
  };
}

function resolveCommandCenterPanelTarget(target: WorkspacePanelTarget): WorkspaceTabTarget {
  switch (target) {
    case "changes":
      return { kind: "changes_tree" };
    case "files":
      return { kind: "files" };
    case "pull-request":
      return { kind: "pull_request" };
  }
}

function useLastMainPane(input: {
  workspaceKey: string | null;
  layout: WorkspaceLayout | null;
  explorerSidebarPaneId: string | null;
}) {
  const lastMainPaneRef = useRef<{ workspaceKey: string | null; paneId: string | null }>({
    workspaceKey: null,
    paneId: null,
  });
  if (lastMainPaneRef.current.workspaceKey !== input.workspaceKey) {
    lastMainPaneRef.current = { workspaceKey: input.workspaceKey, paneId: null };
  }
  const focusedPaneId = input.layout?.focusedPaneId ?? null;
  if (focusedPaneId && focusedPaneId !== input.explorerSidebarPaneId) {
    lastMainPaneRef.current.paneId = focusedPaneId;
  }
  return lastMainPaneRef;
}

function resolveWorkspaceRunControls<T>({
  scriptCount,
  launches,
  launchManagementAvailable,
}: {
  scriptCount: number;
  launches: T[];
  launchManagementAvailable: boolean;
}) {
  return {
    visible: scriptCount > 0 || (launchManagementAvailable && launches.length > 0),
    launches: launchManagementAvailable ? launches : [],
  };
}

function WorkspaceRunControlsButton({
  visible,
  actions,
  serverId,
  workspaceId,
  scripts,
  launches,
  liveTerminalIds,
  onScriptTerminalStarted,
  onViewTerminal,
  onOpenUrlInBrowserTab,
}: {
  visible: boolean;
  actions: ReturnType<typeof useWorkspaceScriptActions>;
  serverId: string;
  workspaceId: string;
  scripts: WorkspaceDescriptor["scripts"];
  launches: WorkspaceDescriptor["launches"];
  liveTerminalIds: string[];
  onScriptTerminalStarted: (terminalId: string) => void;
  onViewTerminal: (terminalId: string) => void;
  onOpenUrlInBrowserTab: (url: string) => void;
}): ReactElement | null {
  if (!visible) return null;
  return (
    <WorkspaceScriptsButton
      actions={actions}
      serverId={serverId}
      workspaceId={workspaceId}
      scripts={scripts}
      launches={launches}
      liveTerminalIds={liveTerminalIds}
      onScriptTerminalStarted={onScriptTerminalStarted}
      onViewTerminal={onViewTerminal}
      onOpenUrlInBrowserTab={onOpenUrlInBrowserTab}
      hideLabels
    />
  );
}

function isFocusedWorkspaceRoute(input: {
  isRouteFocused: boolean;
  serverId: string;
  workspaceId: string;
}): boolean {
  return input.isRouteFocused && input.serverId !== "" && input.workspaceId !== "";
}

function resolveCenterColumnChromeState(input: {
  isMobile: boolean;
  rendersDesktopSplitContent: boolean;
  isExplorerSidebarShowing: boolean;
  desktopFocusModeEnabled: boolean;
  compactHeaderFloating: boolean;
}) {
  const corners =
    !input.isMobile && input.isExplorerSidebarShowing && !input.desktopFocusModeEnabled
      ? ("top-left" as const)
      : ("both" as const);
  const floating =
    input.isMobile && !input.rendersDesktopSplitContent && input.compactHeaderFloating;
  let headerMode: "none" | "compact" | "adaptive" = "adaptive";
  if (input.rendersDesktopSplitContent) {
    headerMode = "none";
  } else if (input.isMobile) {
    headerMode = "compact";
  }
  return { corners, floating, headerMode };
}

// oxlint-disable-next-line eslint(complexity) -- workspace header combines current pane and launch controls
function WorkspaceScreenContent({
  serverId,
  workspaceId,
  isRouteFocused,
}: WorkspaceScreenContentProps) {
  const { t } = useTranslation();
  const centerChrome = useCenterChromeLayout();
  const workspaceActionsInBar = centerChrome.actionsPlacement === "vertical-bar";
  const toast = useToast();
  const isMobile = useIsCompactFormFactor();
  const canRenderDesktopPaneSplits = supportsDesktopPaneSplits();
  const layoutMode = resolveWorkspaceLayoutMode({ canDockSidebars: !isMobile });
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const desktopFocusModeEnabled = isFocusModeEnabled && !isMobile;
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);

  const normalizedServerId = useMemo(() => trimNonEmpty(decodeSegment(serverId)) ?? "", [serverId]);
  useActiveRefusalHost(normalizedServerId, isRouteFocused);

  const normalizedWorkspaceId = useMemo(
    () => resolveWorkspaceRouteId({ routeWorkspaceId: workspaceId }) ?? "",
    [workspaceId],
  );
  const workspaceDescriptor = useWorkspace(normalizedServerId, normalizedWorkspaceId);
  useEffect(() => {
    if (!normalizedServerId || !normalizedWorkspaceId || workspaceDescriptor) return;
    void getHostRuntimeStore()
      .prepareWorkspaceRoute(normalizedServerId, normalizedWorkspaceId)
      .catch(() => undefined);
  }, [normalizedServerId, normalizedWorkspaceId, workspaceDescriptor]);
  // The focused workspace keeps its script status live even when no sidebar or viewed agent
  // timeline demands the directory. Retained, hidden workspaces release it.
  useEffect(() => {
    if (!isRouteFocused || !normalizedServerId || !normalizedWorkspaceId) return;
    return getHostRuntimeStore().acquireScriptStatusDemand(
      normalizedServerId,
      normalizedWorkspaceId,
    );
  }, [isRouteFocused, normalizedServerId, normalizedWorkspaceId]);
  const workspaceScripts = getWorkspaceScripts(workspaceDescriptor);
  const workspaceLaunches = getWorkspaceLaunches(workspaceDescriptor);
  const { handleRetryHost, handleManageHost, handleDismissMissingWorkspace } =
    useWorkspaceRouteActions(normalizedServerId);

  const client = useHostRuntimeClient(normalizedServerId);
  const isConnected = useHostRuntimeIsConnected(normalizedServerId);
  const supportsProvidersSnapshot = useSessionStore(
    (state) => state.sessions[normalizedServerId]?.serverInfo?.features?.providersSnapshot === true,
  );
  const workspaceLaunchManagementAvailable = useSessionStore((state) =>
    canManageWorkspaceLaunches(state.sessions[normalizedServerId]?.serverInfo),
  );
  const workspaceDirectory = workspaceDescriptor?.workspaceDirectory || null;
  const isMissingWorkspaceDirectory = Boolean(workspaceDescriptor) && !workspaceDirectory;
  const [isImportSheetVisible, setIsImportSheetVisible] = useState(false);
  const canOpenImportSheet = [client, isConnected, workspaceDirectory].every(Boolean);
  const openImportSheet = useCallback(() => {
    setIsImportSheetVisible(true);
  }, []);
  const closeImportSheet = useCallback(() => {
    setIsImportSheetVisible(false);
  }, []);

  useEffect(() => {
    if (
      !isRouteFocused ||
      !isConnected ||
      !client ||
      !workspaceDirectory ||
      !supportsProvidersSnapshot
    ) {
      return;
    }
    prefetchProvidersSnapshot(normalizedServerId, client, { cwd: workspaceDirectory });
  }, [
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    supportsProvidersSnapshot,
    workspaceDirectory,
  ]);

  const persistenceKey = useMemo(
    () =>
      buildWorkspaceTabPersistenceKey({
        serverId: normalizedServerId,
        workspaceId: normalizedWorkspaceId,
      }),
    [normalizedServerId, normalizedWorkspaceId],
  );
  const openTab = useWorkspaceLayoutStore((state) => state.openTab);
  const replaceWorkspaceTabTarget = useWorkspaceLayoutStore((state) => state.replaceTab);
  const openWorkspaceTabFocused = useCallback(
    (workspaceKey: string, target: WorkspaceTabTarget, placement?: WorkspaceTabPlacement) =>
      openTab({ workspaceKey, target, intent: "reveal", placement }),
    [openTab],
  );
  const createWorkspaceTab = useCallback(
    (
      workspaceKey: string,
      target: WorkspaceTabTarget,
      placement?: WorkspaceTabPlacement,
      stateValue?: JsonValue,
    ) => openTab({ workspaceKey, target, intent: "new", placement, state: stateValue }),
    [openTab],
  );
  const revealWorkspaceChildTab = useCallback(
    (
      workspaceKey: string,
      target: WorkspaceTabTarget,
      parentTabId: string,
      placement?: WorkspaceTabPlacement,
    ) => openTab({ workspaceKey, target, intent: "reveal", parentTabId, placement }),
    [openTab],
  );
  const panelRevisions = useWorkspaceLayoutStore((state) =>
    persistenceKey ? state.panelRevisionByWorkspace[persistenceKey] : undefined,
  );
  const focusWorkspacePane = useWorkspaceLayoutStore((state) => state.focusPane);
  const hasHydratedWorkspaces = useSessionStore(
    (state) => state.sessions[normalizedServerId]?.hasHydratedWorkspaces ?? false,
  );
  const pendingOpenTarget = usePendingWorkspaceOpen({
    onOpened: revealWorkspaceTab,
    workspaceKey: persistenceKey,
    hasHydratedWorkspaces,
    workspaceExists: workspaceDescriptor !== null,
  });
  const archive = useArchivedWorkspace(
    workspaceDescriptor
      ? null
      : { serverId: normalizedServerId, workspaceId: normalizedWorkspaceId },
  );
  const workspaceRecovery = useWorkspaceRecovery({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    enabled: shouldInspectWorkspaceRecovery({
      hasHydratedWorkspaces,
      workspace: workspaceDescriptor,
      pendingOpenTarget,
      archive,
    }),
  });

  const selectWorkspaceAgentVisibility = useMemo(
    () =>
      createWorkspaceAgentVisibilitySelector({
        serverId: normalizedServerId,
        workspaceId: normalizedWorkspaceId,
      }),
    [normalizedServerId, normalizedWorkspaceId],
  );
  const workspaceAgentVisibility = useStoreWithEqualityFn(
    useSessionStore,
    selectWorkspaceAgentVisibility,
    workspaceAgentVisibilityEqual,
  );

  const {
    handleTerminalCreated,
    handleScriptTerminalSelected,
    handleWorkspacePathUnavailable,
    handleTerminalCreateQueued,
    handleTerminalCreateFailed,
  } = useWorkspaceTerminalTabActions({
    persistenceKey,
    openWorkspaceTabFocused,
    replaceWorkspaceTabTarget,
    labels: {
      workspacePathUnavailable: t("workspace.header.toasts.workspacePathUnavailable"),
      terminalQueued: t("workspace.header.toasts.terminalQueued"),
    },
    toast,
  });
  const queryClient = useQueryClient();
  const {
    createMutation: createTerminalMutation,
    createTerminal,
    handleScriptTerminalStarted,
    handleViewScriptTerminal,
    knownTerminalIds,
    liveTerminalIds,
    pendingCreateInput: pendingTerminalCreateInput,
    query: terminalsQuery,
    queryKey: terminalsQueryKey,
    standaloneTerminalIds,
  } = useWorkspaceTerminals({
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
    workspaceScripts,
    hasHydratedWorkspaces,
    isMissingWorkspaceDirectory,
    onTerminalCreated: handleTerminalCreated,
    onScriptTerminalSelected: handleScriptTerminalSelected,
    onWorkspacePathUnavailable: handleWorkspacePathUnavailable,
    onTerminalCreateQueued: handleTerminalCreateQueued,
    onTerminalCreateFailed: handleTerminalCreateFailed,
  });
  const scriptActions = useWorkspaceScriptActions({
    client,
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    scripts: workspaceScripts,
    onScriptTerminalStarted: handleScriptTerminalStarted,
  });

  const { checkoutQuery, isCheckoutStatusLoading } = useWorkspaceCheckoutStatus({
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
  });
  const hasHydratedAgents = useSessionStore(
    (state) => state.sessions[normalizedServerId]?.hasHydratedAgents ?? false,
  );
  // An undo puts the row back before the host restores its agents. Their tabs stay until it settles.
  const isArchiveUndoRunning = useWorkspaceArchiveUndoRunning({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
  });
  const hostName = useWorkspaceHostName(normalizedServerId);
  const workspaceRouteState = useResolvedWorkspaceRouteState({
    serverId: normalizedServerId,
    hostName,
    workspace: workspaceDescriptor,
    hasHydratedWorkspaces,
    recovery: workspaceRecovery.state,
    isLookingUpArchive: archive.pending,
  });
  const workspaceHeaderCheckoutState = buildWorkspaceHeaderCheckoutState({
    isCheckoutStatusLoading,
    isError: checkoutQuery.isError,
    data: checkoutQuery.data,
  });
  const {
    isWorkspaceHeaderLoading,
    workspaceHeaderTitle,
    workspaceHeaderSubtitle,
    isWorkspaceHeaderSubtitleDistinct,
    isGitCheckout,
    currentBranchName,
  } = deriveWorkspaceHeaderFields({
    workspace: workspaceDescriptor,
    checkoutState: workspaceHeaderCheckoutState,
  });
  const showMobileAgent = usePanelStore((state) => state.showMobileAgent);

  const isExplorerSidebarShowing = useIsExplorerSidebarOpen({
    isCompact: isMobile,
    workspaceKey: persistenceKey,
  });
  const hasPullRequest = useWorkspacePullRequestDiscovery({
    workspaceKey: persistenceKey,
    serverId: normalizedServerId,
    cwd: workspaceDirectory,
    workspaceActive: isRouteFocused,
    isGit: isGitCheckout,
    layoutMode,
    explorerOpen: isExplorerSidebarShowing,
  });

  useEffect(() => {
    // Back dismisses the compact overlay only. On a wide native layout the
    // explorer is a tab, `showMobileAgent` has no rendered consumer, and
    // returning true would swallow Back with nothing to show for it.
    if (!isRouteFocused || isWeb || !isMobile || !isExplorerSidebarShowing) {
      return;
    }

    const handler = BackHandler.addEventListener("hardwareBackPress", () => {
      showMobileAgent();
      return true;
    });

    return () => handler.remove();
  }, [isExplorerSidebarShowing, isMobile, isRouteFocused, showMobileAgent]);

  const workspaceLayout = useWorkspaceLayoutStore((state) =>
    persistenceKey ? (state.layoutByWorkspace[persistenceKey] ?? null) : null,
  );
  const unfocusedPaneId = useWorkspaceLayoutStore((state) =>
    persistenceKey ? state.focusRestorationByWorkspace[persistenceKey]?.restorePaneId : undefined,
  );
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    persistenceKey ? selectExplorerSidebarPaneId(state, persistenceKey) : null,
  );
  const paneFocusSuspended = useWorkspaceLayoutStore((state) =>
    persistenceKey ? selectPaneFocusSuspended(state, persistenceKey) : false,
  );
  const lastMainPaneRef = useLastMainPane({
    workspaceKey: persistenceKey,
    layout: workspaceLayout,
    explorerSidebarPaneId,
  });
  const lastMainPaneId = lastMainPaneRef.current.paneId;
  const hasHydratedWorkspaceLayoutStore = useWorkspaceLayoutStoreHydrated();
  const workspaceSetupStatus = getWorkspaceSetupStatus(workspaceDescriptor);
  const claimFailedSetupSurface = useWorkspaceSetupStore((state) => state.claimFailedSetupSurface);
  const supportsSetupObservation = useHostFeature(normalizedServerId, "workspaceSetupObservation");
  const showWorkspaceSetup = shouldShowWorkspaceSetup(
    workspaceSetupStatus,
    supportsSetupObservation,
  );
  const uiTabs = useMemo(
    () => (workspaceLayout ? collectAllTabs(workspaceLayout.root) : EMPTY_UI_TABS),
    [workspaceLayout],
  );
  useOpenAgentTabLabels({
    client,
    serverId: normalizedServerId,
    tabs: uiTabs,
    enabled: hasHydratedWorkspaceLayoutStore,
  });
  useSyncWorkspaceActiveBrowser({
    workspaceLayout,
    isRouteFocused,
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
  });
  const openWorkspaceTabInBackground = useCallback(
    (workspaceKey: string, target: WorkspaceTabTarget, placement?: WorkspaceTabPlacement) =>
      openTab({ workspaceKey, target, intent: "background", placement }),
    [openTab],
  );
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const pullRequestOpenLocation = useSettings((settings) => settings.pullRequestOpenLocation);
  const selectWorkspaceTabInPane = useWorkspaceLayoutStore((state) => state.selectTabInPane);
  const sheets = useWorkspaceLayoutStore((state) =>
    persistenceKey ? (state.sheetsByWorkspace[persistenceKey] ?? NO_SHEETS) : NO_SHEETS,
  );
  const setWorkspaceTabState = useWorkspaceLayoutStore((state) => state.setTabState);
  const reconcileWorkspaceTabs = useWorkspaceLayoutStore((state) => state.reconcileTabs);
  const splitWorkspacePane = useWorkspaceLayoutStore((state) => state.splitPane);
  const splitWorkspacePaneEmpty = useWorkspaceLayoutStore((state) => state.splitPaneEmpty);
  const moveWorkspaceTabToPane = useWorkspaceLayoutStore((state) => state.moveTabToPane);
  const handleToggleExplorerSidebar = useCallback(() => {
    toggleExplorerSidebar({
      isCompact: isMobile,
      workspaceKey: persistenceKey,
    });
  }, [isMobile, persistenceKey]);
  const paneFocusSuppressedRef = useRef(false);
  const resizeWorkspaceSplit = useWorkspaceLayoutStore((state) => state.resizeSplit);
  const reorderWorkspaceTabsInPane = useWorkspaceLayoutStore((state) => state.reorderTabsInPane);
  const _pinnedAgentIds = useWorkspaceLayoutStore((state) =>
    persistenceKey
      ? (state.pinnedAgentIdsByWorkspace[persistenceKey] ?? EMPTY_PINNED_AGENT_IDS)
      : EMPTY_PINNED_AGENT_IDS,
  );
  const hiddenAgentIds = useWorkspaceLayoutStore((state) =>
    persistenceKey ? (state.hiddenAgentIdsByWorkspace[persistenceKey] ?? EMPTY_SET) : EMPTY_SET,
  );
  const pendingByDraftId = useCreateFlowStore((state) => state.pendingByDraftId);
  const closingTabIds = useClosingWorkspaceTabIds(persistenceKey);

  const focusedPaneTabState = useMemo(
    () =>
      deriveWorkspacePaneState({
        layout: workspaceLayout,
        tabs: uiTabs,
        paneId: workspaceLayout?.focusedPaneId ?? unfocusedPaneId,
      }),
    [uiTabs, workspaceLayout, unfocusedPaneId],
  );
  const viewedTimelineSync = useSessionStore(
    (state) => state.sessions[normalizedServerId]?.viewedTimelineSync ?? null,
  );
  const syncFocusedPaneOnly = useMemo(
    () => isMobile || isFocusModeEnabled || !supportsDesktopPaneSplits(),
    [isFocusModeEnabled, isMobile],
  );
  const visibleAgentIds = useVisibleAgentIds({
    layout: workspaceLayout,
    tabs: uiTabs,
    routeFocused: canSyncVisibleAgents(
      isRouteFocused,
      workspaceRouteState.kind,
      workspaceDescriptor !== null,
    ),
    focusedPaneOnly: syncFocusedPaneOnly,
    explorerPaneId: explorerSidebarPaneId,
    explorerVisible: isExplorerSidebarShowing,
  });
  useEffect(() => {
    for (const agentId of visibleAgentIds) {
      void getHostRuntimeStore()
        .prepareAgentTimeline(normalizedServerId, agentId)
        .catch(() => undefined);
    }
  }, [normalizedServerId, visibleAgentIds]);
  useLayoutEffect(() => {
    if (!persistenceKey || !viewedTimelineSync) {
      return;
    }
    viewedTimelineSync.replaceVisibleAgentIds(persistenceKey, visibleAgentIds);
  }, [persistenceKey, viewedTimelineSync, visibleAgentIds]);
  useEffect(() => {
    if (!persistenceKey || !viewedTimelineSync) {
      return;
    }
    return () => viewedTimelineSync.replaceVisibleAgentIds(persistenceKey, []);
  }, [persistenceKey, viewedTimelineSync]);
  const setFocusedAgentId = useSessionStore((state) => state.setFocusedAgentId);
  const setFocusedTerminalId = useSessionStore((state) => state.setFocusedTerminalId);
  const focusedPaneAgentId = useMemo(() => {
    const target = focusedPaneTabState.activeTab?.descriptor.target;
    if (target?.kind !== "agent") {
      return null;
    }
    return target.agentId;
  }, [focusedPaneTabState.activeTab]);
  const focusedPaneTerminalId = useMemo(() => {
    const target = focusedPaneTabState.activeTab?.descriptor.target;
    if (target?.kind !== "terminal") {
      return null;
    }
    return target.terminalId;
  }, [focusedPaneTabState.activeTab]);

  const {
    displayedRouteState: displayedWorkspaceRouteState,
    revealHolds,
    isHoldingHandoff,
    isPaneRouteFocused,
    effectivePaneFocusSuspended,
  } = usePostUnarchiveWorkspaceRouteState({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    persistenceKey,
    hasActiveWorkspace: workspaceDescriptor !== null,
    hasHydratedWorkspaceLayoutStore,
    hasHydratedAgents,
    autoOpenAgentIds: workspaceAgentVisibility.autoOpenAgentIds,
    hiddenAgentIds,
    uiTabs,
    visibleAgentIds,
    routeState: workspaceRouteState,
    isRouteFocused,
    paneFocusSuspended,
  });

  useEffect(() => {
    if (!isPaneRouteFocused) {
      return;
    }
    setFocusedAgentId(normalizedServerId, focusedPaneAgentId);
    setFocusedTerminalId(normalizedServerId, focusedPaneTerminalId);
  }, [
    focusedPaneAgentId,
    focusedPaneTerminalId,
    isPaneRouteFocused,
    normalizedServerId,
    setFocusedAgentId,
    setFocusedTerminalId,
  ]);

  useEffect(() => {
    if (!isRouteFocused) {
      return;
    }
    return () => {
      setFocusedAgentId(normalizedServerId, null);
      setFocusedTerminalId(normalizedServerId, null);
    };
  }, [isRouteFocused, normalizedServerId, setFocusedAgentId, setFocusedTerminalId]);

  const openWorkspaceDraftTab = useCallback(
    function openWorkspaceDraftTab(input?: {
      ambient?: boolean;
      draftId?: string;
      focus?: boolean;
      paneId?: string | null;
    }) {
      if (!persistenceKey) {
        return null;
      }

      const target = normalizeWorkspaceTabTarget({
        kind: "draft",
        draftId: trimNonEmpty(input?.draftId) ?? generateDraftId(),
      });
      invariant(target?.kind === "draft", "Draft tab target must be valid");
      if (input?.ambient) {
        return openWorkspaceTabFocused(persistenceKey, target);
      }
      const placement = paneLocalPlacement(input?.paneId);
      if (input?.focus === false) {
        return openWorkspaceTabInBackground(persistenceKey, target, placement);
      }
      return openWorkspaceTabFocused(persistenceKey, target, placement);
    },
    [openWorkspaceTabFocused, openWorkspaceTabInBackground, persistenceKey],
  );

  useLayoutEffect(() => {
    if (!isRouteFocused) {
      return;
    }
    if (!normalizedServerId || !normalizedWorkspaceId || !persistenceKey) {
      return;
    }
    if (!hasHydratedWorkspaceLayoutStore) {
      return;
    }

    const hasActivePendingDraftCreateInWorkspace = uiTabs.some((tab) => {
      if (tab.target.kind !== "draft") {
        return false;
      }
      const pending = pendingByDraftId[tab.target.draftId];
      return pending?.serverId === normalizedServerId && pending.lifecycle === "active";
    });

    reconcileWorkspaceTabs(
      persistenceKey,
      buildWorkspaceTabSnapshot({
        agentVisibility: workspaceAgentVisibility,
        agentsHydrated: hasHydratedAgents && !isArchiveUndoRunning,
        terminalsHydrated: terminalsQuery.isSuccess,
        knownTerminalIds,
        standaloneTerminalIds,
        hasActivePendingTerminalCreate:
          createTerminalMutation.isPending || pendingTerminalCreateInput !== null,
        hasActivePendingDraftCreate: hasActivePendingDraftCreateInWorkspace,
      }),
    );
  }, [
    hasHydratedAgents,
    isArchiveUndoRunning,
    hasHydratedWorkspaceLayoutStore,
    pendingTerminalCreateInput,
    createTerminalMutation.isPending,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    pendingByDraftId,
    persistenceKey,
    reconcileWorkspaceTabs,
    knownTerminalIds,
    standaloneTerminalIds,
    terminalsQuery.isSuccess,
    uiTabs,
    workspaceAgentVisibility,
  ]);

  const activeTabId = focusedPaneTabState.activeTabId;
  const activeTab = focusedPaneTabState.activeTab;

  const tabs = useMemo<WorkspaceTabDescriptor[]>(
    () => focusedPaneTabState.tabs.map((tab) => tab.descriptor),
    [focusedPaneTabState.tabs],
  );
  const hasSetupTab = useMemo(
    () =>
      uiTabs.some(
        (tab) => tab.target.kind === "setup" && tab.target.workspaceId === normalizedWorkspaceId,
      ),
    [normalizedWorkspaceId, uiTabs],
  );
  const workspaceSwitchDestination = useWorkspaceSwitchDestination(
    normalizedServerId,
    normalizedWorkspaceId,
    isRouteFocused,
  );
  const switchDestinationRef = useRef(workspaceSwitchDestination);
  switchDestinationRef.current = workspaceSwitchDestination;
  const relinquishWorkspaceSwitch = useCallback(() => {
    switchDestinationRef.current?.relinquish();
  }, []);

  const navigateToTabId = useCallback(
    function navigateToTabId(tabId: string) {
      if (!tabId || !persistenceKey) {
        return;
      }
      relinquishWorkspaceSwitch();
      revealWorkspaceTab(persistenceKey, tabId);
    },
    [persistenceKey, relinquishWorkspaceSwitch],
  );
  const selectTabInPane = useCallback(
    (paneId: string, tabId: string) => {
      if (persistenceKey) {
        relinquishWorkspaceSwitch();
        selectWorkspaceTabInPane(persistenceKey, paneId, tabId);
      }
    },
    [persistenceKey, relinquishWorkspaceSwitch, selectWorkspaceTabInPane],
  );
  // A "Show all" import can land in another workspace entirely; that
  // agent has no tab here, so it opens its own workspace instead.
  const navigateToImportedAgent = useNavigateToImportedAgent(normalizedServerId);
  const handleImportedAgent = useCallback(
    (agentId: string) => {
      if (!persistenceKey) {
        return;
      }
      const tabId = openWorkspaceTabFocused(
        persistenceKey,
        { kind: "agent", agentId },
        FOCUSED_PANE_PLACEMENT,
      );
      if (tabId) {
        navigateToTabId(tabId);
      }
    },
    [navigateToTabId, openWorkspaceTabFocused, persistenceKey],
  );

  useEffect(() => {
    if (!isRouteFocused) {
      return;
    }
    if (!persistenceKey) {
      return;
    }
    if (!shouldSeedWorkspaceSetupTab(workspaceSetupStatus)) {
      return;
    }

    const target = normalizeWorkspaceTabTarget({
      kind: "setup",
      workspaceId: normalizedWorkspaceId,
    });
    if (!target) {
      return;
    }
    if (
      !claimFailedSetupSurface({
        serverId: normalizedServerId,
        workspaceId: normalizedWorkspaceId,
        status: workspaceSetupStatus,
      })
    ) {
      return;
    }
    if (hasSetupTab) {
      return;
    }

    openWorkspaceTabInBackground(persistenceKey, target, {
      mode: "prefer",
      paneId: DEFAULT_PANE_ID,
    });
  }, [
    claimFailedSetupSurface,
    hasSetupTab,
    isRouteFocused,
    normalizedWorkspaceId,
    normalizedServerId,
    openWorkspaceTabInBackground,
    persistenceKey,
    workspaceSetupStatus,
  ]);

  const handleOpenFileFromChat = useCallback(
    (location: WorkspaceFileLocation, parentTabId?: string | null) => {
      const normalizedLocation = normalizeWorkspaceFileLocation(location);
      if (!normalizedLocation) {
        return;
      }
      if (!persistenceKey) {
        return;
      }
      const target = createWorkspaceFileTabTarget(normalizedLocation);
      const tabId = parentTabId
        ? revealWorkspaceChildTab(persistenceKey, target, parentTabId, FOCUSED_PANE_PLACEMENT)
        : openWorkspaceTabFocused(persistenceKey, target, FOCUSED_PANE_PLACEMENT);
      if (tabId) {
        navigateToTabId(tabId);
      }
    },
    [navigateToTabId, openWorkspaceTabFocused, revealWorkspaceChildTab, persistenceKey],
  );

  const handleOpenPreferredAssistantFile = useCallback(
    (input: { location: WorkspaceFileLocation; parentTabId?: string | null }) => {
      const location = normalizeWorkspaceFileLocation(input.location);
      if (!location) {
        return;
      }
      if (!persistenceKey) {
        return;
      }

      openPreferredWorkspaceTarget({
        workspaceKey: persistenceKey,
        target: createWorkspaceFileTabTarget(location),
        source: "chatFiles",
        preferences: openInSidePane,
        parentTabId: input.parentTabId,
      });
    },
    [openInSidePane, persistenceKey],
  );

  const handleOpenWorkspaceFileFromPane = useStableEvent(function handleOpenWorkspaceFileFromPane({
    request,
    paneId,
    parentTabId,
    focusPaneBeforeOpen,
  }: {
    request: WorkspaceFileOpenRequest;
    paneId?: string | null;
    parentTabId: string;
    focusPaneBeforeOpen?: boolean;
  }) {
    if (focusPaneBeforeOpen && paneId && persistenceKey) {
      focusWorkspacePane(persistenceKey, paneId);
    }
    if (request.disposition === "side") {
      const location = normalizeWorkspaceFileLocation(request.location);
      if (!location || !persistenceKey) return;
      openWorkspaceTargetBeside({
        workspaceKey: persistenceKey,
        target: createWorkspaceFileTabTarget(location),
        parentTabId,
      });
      return;
    }
    if (request.disposition === "preferred") {
      handleOpenPreferredAssistantFile({
        location: request.location,
        parentTabId,
      });
      return;
    }
    handleOpenFileFromChat(request.location, parentTabId);
  });

  const [hoveredCloseTabKey, setHoveredCloseTabKey] = useState<string | null>(null);
  const { handleRenameTab, renamingTab, handleRenameModalSubmit, handleRenameModalClose } =
    useWorkspaceTabRename({
      client,
      normalizedServerId,
      queryClient,
      terminalsData: terminalsQuery.data,
      terminalsQueryKey,
    });

  const activeTabKey = useMemo(() => activeTabId ?? "", [activeTabId]);
  const handleCreateDraftTab = useCallback(
    (input?: { paneId?: string }) => {
      relinquishWorkspaceSwitch();
      openWorkspaceDraftTab({ paneId: input?.paneId });
    },
    [openWorkspaceDraftTab, relinquishWorkspaceSwitch],
  );

  const handleCreateTerminal = useStableEvent((input?: { paneId?: string }) => {
    relinquishWorkspaceSwitch();
    createTerminal({
      destination: input?.paneId ? { kind: "open", paneId: input.paneId } : { kind: "open" },
    });
  });

  const handleCreateTerminalWithProfile = useCallback(
    (profile: TerminalProfile, paneId?: string) => {
      relinquishWorkspaceSwitch();
      createTerminal({ profile, destination: { kind: "open", paneId } });
    },
    [createTerminal, relinquishWorkspaceSwitch],
  );

  const handleCreateBrowserTab = useCallback(
    (input?: { paneId?: string }) => {
      if (!persistenceKey || !getIsElectron()) {
        return;
      }
      relinquishWorkspaceSwitch();
      const { browserId } = createWorkspaceBrowser();
      openWorkspaceTabFocused(
        persistenceKey,
        { kind: "browser", browserId },
        paneLocalPlacement(input?.paneId),
      );
    },
    [openWorkspaceTabFocused, persistenceKey, relinquishWorkspaceSwitch],
  );

  const handleCreateNewTab = useCallback(
    (input?: { paneId?: string }) => {
      if (!persistenceKey) {
        return;
      }
      relinquishWorkspaceSwitch();
      createWorkspaceTab(persistenceKey, { kind: "new_tab" }, paneLocalPlacement(input?.paneId));
    },
    [createWorkspaceTab, persistenceKey, relinquishWorkspaceSwitch],
  );

  const launchWorkspaceTab = useCallback(
    (selection: NewTabSelection, destination: WorkspaceTabLaunchDestination) => {
      if (!persistenceKey) {
        return;
      }
      const openTarget = (target: WorkspaceTab["target"]) => {
        if (destination.kind === "replace") {
          replaceWorkspaceTabTarget(persistenceKey, destination.tabId, target);
        } else {
          createWorkspaceTab(persistenceKey, target, paneLocalPlacement(destination.paneId));
        }
      };
      if (selection.kind === "target") {
        openTarget(selection.target);
        return;
      }
      if (selection.kind === "agent") {
        openTarget({
          kind: "draft",
          draftId: generateDraftId(),
        });
        return;
      }
      if (selection.kind === "terminal") {
        createTerminal({
          profile: selection.profile,
          destination,
        });
        return;
      }
      const { browserId } = createWorkspaceBrowser();
      openTarget({ kind: "browser", browserId });
    },
    [createTerminal, createWorkspaceTab, persistenceKey, replaceWorkspaceTabTarget],
  );

  const handleOpenUrlInBrowserTab = useCallback(
    (url: string, request?: { sourceBrowserId?: string }) => {
      if (!persistenceKey || !getIsElectron()) {
        return;
      }
      const sourceRecord = request?.sourceBrowserId
        ? getBrowserRecord(request.sourceBrowserId)
        : null;
      const { browserId } = createWorkspaceBrowser({
        initialUrl: url,
        profileSlug: sourceRecord?.profileSlug,
        ...(sourceRecord?.routingMode ? { routingMode: sourceRecord.routingMode } : {}),
      });
      openWorkspaceTabFocused(
        persistenceKey,
        { kind: "browser", browserId },
        FOCUSED_PANE_PLACEMENT,
      );
    },
    [openWorkspaceTabFocused, persistenceKey],
  );

  useDesktopBrowserNewTabRequests({
    enabled: Boolean(persistenceKey),
    workspaceLayout,
    openUrl: handleOpenUrlInBrowserTab,
  });

  const handleSelectSwitcherTab = useCallback(
    (key: string) => {
      navigateToTabId(key);
    },
    [navigateToTabId],
  );

  // The new pane opens empty and the user picks what goes in it from the launcher.
  // Seeding a draft here guessed for them, and guessed "new agent" every time.
  const handleCreateEmptySplit = useCallback(
    (input: { targetPaneId: string; position: "left" | "right" | "top" | "bottom" }) => {
      if (!persistenceKey) {
        return;
      }
      splitWorkspacePaneEmpty(persistenceKey, input);
    },
    [persistenceKey, splitWorkspacePaneEmpty],
  );

  const clearCloseHover = useCallback((closedTabIds: readonly string[]) => {
    setHoveredCloseTabKey((current) =>
      current && closedTabIds.includes(current) ? null : current,
    );
  }, []);

  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(persistenceKey);
  const handleReopenClosedTab = useCallback(() => {
    if (persistenceKey) {
      void reopenClosedWorkspaceTab(persistenceKey);
    }
  }, [persistenceKey]);

  const handleCloseTabById = useCallback(
    async (tabId: string) => {
      relinquishWorkspaceSwitch();
      if (persistenceKey && (await closeWorkspaceTab(persistenceKey, tabId))) {
        clearCloseHover([tabId]);
      }
    },
    [clearCloseHover, persistenceKey, relinquishWorkspaceSwitch],
  );

  const handleCopyAgentId = useCallback(
    async (agentId: string) => {
      if (!agentId) return;
      try {
        await Clipboard.setStringAsync(agentId);
        toast.copied(t("workspace.tabs.toasts.agentIdCopiedLabel"));
      } catch {
        toast.error(t("workspace.tabs.toasts.copyFailed"));
      }
    },
    [toast, t],
  );

  const handleCopyTerminalId = useCallback(
    async (terminalId: string) => {
      if (!terminalId) return;
      try {
        await Clipboard.setStringAsync(terminalId);
        toast.copied(t("workspace.tabs.toasts.terminalIdCopiedLabel"));
      } catch {
        toast.error(t("workspace.tabs.toasts.copyFailed"));
      }
    },
    [toast, t],
  );

  const fileActions = useWorkspaceFileActions({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    workspaceRoot: workspaceDirectory ?? "",
  });

  const { config: daemonConfig } = useDaemonConfig(normalizedServerId);

  const handleCopyResumeCommand = useCallback(
    async (agentId: string) => {
      if (!agentId) return;
      const agent =
        useSessionStore.getState().sessions[normalizedServerId]?.agents?.get(agentId) ?? null;
      const providerSessionId =
        agent?.runtimeInfo?.sessionId ?? agent?.persistence?.sessionId ?? null;
      if (!agent || !providerSessionId) {
        toast.error(t("workspace.tabs.toasts.resumeIdUnavailable"));
        return;
      }

      const command =
        buildProviderCommand({
          provider: agent.provider,
          id: "resume",
          sessionId: providerSessionId,
          providers: daemonConfig?.providers,
        }) ?? null;
      if (!command) {
        toast.error(t("workspace.tabs.toasts.resumeCommandUnavailable"));
        return;
      }
      try {
        await Clipboard.setStringAsync(command);
        toast.copied(t("workspace.tabs.toasts.resumeCommandCopiedLabel"));
      } catch {
        toast.error(t("workspace.tabs.toasts.copyFailed"));
      }
    },
    [daemonConfig, normalizedServerId, toast, t],
  );

  const handleReloadAgent = useCallback(
    async (agentId: string) => {
      if (!client || !isConnected) {
        toast.error(t("workspace.terminal.hostDisconnected"));
        return;
      }

      toast.show(t("workspace.tabs.toasts.reloadingAgent"), { durationMs: null });
      try {
        const refreshed = await client.refreshAgent(agentId);
        // Send the existing cursor: Reload agent keeps the history, so the server
        // returns only the rows it added. When the history was imported again
        // under a new epoch, the cursor reads as stale and the server resets.
        const sessionState = useSessionStore.getState().sessions[normalizedServerId];
        const currentCursor = sessionState?.agentTimelineCursor.get(agentId);
        await getHostRuntimeStore().fetchAgentTimeline(normalizedServerId, agentId, {
          ...planTimelineTailFetch(),
          ...(currentCursor
            ? { cursor: { epoch: currentCursor.epoch, seq: currentCursor.endSeq } }
            : {}),
        });
        if (refreshed.historyDiverged) {
          toast.show(t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"), {
            variant: "warning",
          });
        } else {
          toast.show(t("workspace.tabs.toasts.reloadedAgent"), { variant: "success" });
        }
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("workspace.tabs.toasts.failedToReloadAgent"),
        );
      }
    },
    [client, isConnected, normalizedServerId, toast, t],
  );

  const handleCopyWorkspacePath = useCallback(async () => {
    if (!workspaceDirectory) {
      toast.error(t("workspace.header.toasts.workspacePathUnavailable"));
      return;
    }

    try {
      await Clipboard.setStringAsync(workspaceDirectory);
      toast.copied(t("workspace.header.toasts.workspacePathCopiedLabel"));
    } catch {
      toast.error(t("workspace.tabs.toasts.copyFailed"));
    }
  }, [toast, workspaceDirectory, t]);

  const handleCopyBranchName = useCallback(async () => {
    if (!currentBranchName) {
      toast.error(t("workspace.header.toasts.branchNameUnavailable"));
      return;
    }

    try {
      await Clipboard.setStringAsync(currentBranchName);
      toast.copied(t("workspace.header.toasts.branchNameCopiedLabel"));
    } catch {
      toast.error(t("workspace.tabs.toasts.copyFailed"));
    }
  }, [currentBranchName, toast, t]);

  const handleOpenSetupTab = useCallback(() => {
    if (!persistenceKey) {
      return;
    }
    const target = normalizeWorkspaceTabTarget({
      kind: "setup",
      workspaceId: normalizedWorkspaceId,
    });
    if (!target) {
      return;
    }
    openWorkspaceTabFocused(persistenceKey, target, FOCUSED_PANE_PLACEMENT);
  }, [normalizedWorkspaceId, openWorkspaceTabFocused, persistenceKey]);

  const handleBulkCloseTabs = useCallback(
    async (tabsToClose: WorkspaceTabDescriptor[], scope: BulkCloseScope) => {
      if (!persistenceKey) {
        return;
      }
      const tabIds = tabsToClose.map((tab) => tab.tabId);
      if (await closeWorkspaceTabs(persistenceKey, tabIds, scope)) {
        clearCloseHover(tabIds);
      }
    },
    [clearCloseHover, persistenceKey],
  );

  const handleCloseTabsToLeftInPane = useCallback(
    async (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => {
      const index = paneTabs.findIndex((tab) => tab.tabId === tabId);
      if (index < 0) {
        return;
      }
      await handleBulkCloseTabs(paneTabs.slice(0, index), "left");
    },
    [handleBulkCloseTabs],
  );

  const handleCloseTabsToLeft = useCallback(
    async (tabId: string) => {
      await handleCloseTabsToLeftInPane(tabId, tabs);
    },
    [handleCloseTabsToLeftInPane, tabs],
  );

  const handleCloseTabsToRightInPane = useCallback(
    async (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => {
      const index = paneTabs.findIndex((tab) => tab.tabId === tabId);
      if (index < 0) {
        return;
      }
      await handleBulkCloseTabs(paneTabs.slice(index + 1), "right");
    },
    [handleBulkCloseTabs],
  );

  const handleCloseTabsToRight = useCallback(
    async (tabId: string) => {
      await handleCloseTabsToRightInPane(tabId, tabs);
    },
    [handleCloseTabsToRightInPane, tabs],
  );

  const handleCloseOtherTabsInPane = useCallback(
    async (tabId: string, paneTabs: WorkspaceTabDescriptor[]) => {
      await handleBulkCloseTabs(
        paneTabs.filter((tab) => tab.tabId !== tabId),
        "others",
      );
    },
    [handleBulkCloseTabs],
  );

  const handleCloseOtherTabs = useCallback(
    async (tabId: string) => {
      await handleCloseOtherTabsInPane(tabId, tabs);
    },
    [handleCloseOtherTabsInPane, tabs],
  );

  const handleClosePane = useCallback(
    async (paneId: string) => {
      if (!persistenceKey) {
        return;
      }
      const closingIds = workspaceLayout
        ? (findPaneById(workspaceLayout.root, paneId)?.tabIds ?? [])
        : [];
      if (await closeWorkspacePane(persistenceKey, paneId)) {
        clearCloseHover(closingIds);
      }
    },
    [clearCloseHover, persistenceKey, workspaceLayout],
  );

  const handleWorkspacePanelOpenAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      const panel = PANEL_OPEN_ACTIONS[invocation.actionId];
      if (!panel) return DECLINED;
      if (!persistenceKey) return;

      const target = resolveCommandCenterPanelTarget(panel.target);
      if (panel.placement === "supporting") {
        if (panel.target === "files" || panel.target === "changes") {
          openExplorerSidebarView({
            isCompact: isMobile,
            workspaceKey: persistenceKey,
            view: panel.target === "files" ? "files" : "changes",
          });
          return;
        }
        if (panel.target === "pull-request") {
          openWorkspacePullRequest({
            isCompact: isMobile,
            workspaceKey: persistenceKey,
            destination: pullRequestOpenLocation,
          });
          return;
        }
        openWorkspaceTabFocused(persistenceKey, target, FOCUSED_PANE_PLACEMENT);
        return;
      }
      if (panel.placement === "side-pane") {
        openWorkspaceTargetBeside({
          workspaceKey: persistenceKey,
          target,
        });
        return;
      }
      const focusedPaneId = focusedPaneTabState.pane?.id;
      openWorkspaceTabFocused(
        persistenceKey,
        target,
        focusedPaneId ? { mode: "pane", paneId: focusedPaneId } : undefined,
      );
      return;
    },
    [
      focusedPaneTabState.pane?.id,
      isMobile,
      openWorkspaceTabFocused,
      persistenceKey,
      pullRequestOpenLocation,
    ],
  );

  const handleWorkspaceCurrentTabMetadataAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      const descriptor = activeTab?.descriptor;
      switch (invocation.actionId) {
        case "paseo/workspace.tab.rename-current":
          if (descriptor) handleRenameTab(descriptor);
          return;
        case "paseo/workspace.tab.reload-current":
          if (descriptor?.target.kind === "agent")
            void handleReloadAgent(descriptor.target.agentId);
          return;
        case "paseo/workspace.tab.copy-resume-command":
          if (descriptor?.target.kind === "agent") {
            void handleCopyResumeCommand(descriptor.target.agentId);
          }
          return;
        case "paseo/workspace.tab.copy-id":
          if (descriptor?.target.kind === "agent")
            void handleCopyAgentId(descriptor.target.agentId);
          if (descriptor?.target.kind === "terminal") {
            void handleCopyTerminalId(descriptor.target.terminalId);
          }
          return;
        default:
          return DECLINED;
      }
    },
    [
      activeTab,
      handleCopyAgentId,
      handleCopyResumeCommand,
      handleCopyTerminalId,
      handleReloadAgent,
      handleRenameTab,
    ],
  );

  const handleWorkspaceCurrentTabFileAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      const target = activeTab?.descriptor.target;
      if (target?.kind !== "file") return;
      if (invocation.actionId === "paseo/workspace.tab.copy-file-path")
        void fileActions.copyPath(target.path);
      if (invocation.actionId === "paseo/workspace.tab.reveal-in-files") {
        void fileActions.revealInFiles(target.path);
      }
      return;
    },
    [activeTab, fileActions],
  );

  const handleWorkspaceCurrentTabCloseAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      if (!activeTabId) return;
      if (invocation.actionId === "paseo/workspace.tab.close-left") {
        void handleCloseTabsToLeft(activeTabId);
        return;
      }
      if (invocation.actionId === "paseo/workspace.tab.close-right") {
        void handleCloseTabsToRight(activeTabId);
        return;
      }
      if (invocation.actionId === "paseo/workspace.tab.close-others") {
        void handleCloseOtherTabs(activeTabId);
        return;
      }
      return DECLINED;
    },
    [activeTabId, handleCloseOtherTabs, handleCloseTabsToLeft, handleCloseTabsToRight],
  );

  const handleWorkspaceTabAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      switch (invocation.actionId) {
        case "paseo/workspace.terminal.new":
          handleCreateTerminal();
          return;
        case "paseo/workspace.tab.menu.open":
          handleCreateNewTab({ paneId: focusedPaneTabState.pane?.id });
          return;
        case "paseo/workspace.tab.close-current":
          if (activeTabId) {
            void handleCloseTabById(activeTabId);
          }
          return;
        case "paseo/workspace.tab.navigate.index": {
          if (invocation.index === undefined) return DECLINED;
          const next = tabs[invocation.index - 1] ?? null;
          if (next?.tabId) {
            navigateToTabId(next.tabId);
          }
          return;
        }
        case "paseo/workspace.tab.previous":
        case "paseo/workspace.tab.next": {
          if (tabs.length > 0) {
            const delta = invocation.actionId === "paseo/workspace.tab.next" ? 1 : -1;
            const currentIndex = tabs.findIndex((tab) => tab.tabId === activeTabId);
            const fromIndex = currentIndex >= 0 ? currentIndex : 0;
            const nextIndex = (fromIndex + delta + tabs.length) % tabs.length;
            const next = tabs[nextIndex] ?? null;
            if (next?.tabId) {
              navigateToTabId(next.tabId);
            }
          }
          return;
        }
        default:
          return DECLINED;
      }
    },
    [
      activeTabId,
      handleCloseTabById,
      handleCreateNewTab,
      handleCreateTerminal,
      focusedPaneTabState.pane?.id,
      navigateToTabId,
      tabs,
    ],
  );

  const handleWorkspaceDirectTargetAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      const paneId = focusedPaneTabState.pane?.id;
      switch (invocation.actionId) {
        case "paseo/workspace.tab.target.agent":
          handleCreateDraftTab({ paneId });
          return;
        case "paseo/workspace.tab.target.browser":
          handleCreateBrowserTab({ paneId });
          return;
        case "paseo/workspace.tab.target.changes":
          if (persistenceKey && isGitCheckout) {
            openExplorerSidebarView({
              isCompact: isMobile,
              workspaceKey: persistenceKey,
              view: "changes",
            });
          }
          return;
        case "paseo/workspace.tab.target.files":
          if (persistenceKey) {
            openExplorerSidebarView({
              isCompact: isMobile,
              workspaceKey: persistenceKey,
              view: "files",
            });
          }
          return;
        default:
          return DECLINED;
      }
    },
    [
      focusedPaneTabState.pane?.id,
      handleCreateBrowserTab,
      handleCreateDraftTab,
      isGitCheckout,
      isMobile,
      persistenceKey,
    ],
  );

  const handleWorkspaceSidebarAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      if (invocation.actionId === "paseo/sidebar.toggle.right") {
        handleToggleExplorerSidebar();
        return;
      }
      if (invocation.actionId !== "paseo/sidebar.toggle.both") {
        return DECLINED;
      }
      // This screen owns the layout key and the checkout, so it is the only
      // place that can read "is the explorer open" correctly.
      const panel = usePanelStore.getState();
      toggleDesktopSidebarsWithCheckoutIntent({
        isAgentListOpen: selectIsAgentListOpen(panel, { isCompact: isMobile }),
        isExplorerOpen: isExplorerSidebarOpen({
          isCompact: isMobile,
          workspaceKey: persistenceKey,
        }),
        openAgentList: () => panel.openAgentListForLayout({ isCompact: isMobile }),
        closeAgentList: () => panel.closeAgentListForLayout({ isCompact: isMobile }),
        toggleExplorer: handleToggleExplorerSidebar,
      });
      return;
    },
    [handleToggleExplorerSidebar, isMobile, persistenceKey],
  );

  const handleWorkspacePaneAction = useCallback(
    (invocation: ActionInvocation): void | ActionDeclined => {
      if (invocation.actionId === "paseo/workspace.focus.toggle") {
        toggleFocusMode();
        return;
      }

      if (!persistenceKey || !workspaceLayout) {
        return;
      }

      const focusedPane = focusedPaneTabState.pane;
      if (!focusedPane) {
        return;
      }

      if (invocation.actionId === "paseo/workspace.pane.split.right") {
        handleCreateEmptySplit({
          targetPaneId: focusedPane.id,
          position: "right",
        });
        return;
      }

      if (invocation.actionId === "paseo/workspace.pane.split.down") {
        handleCreateEmptySplit({
          targetPaneId: focusedPane.id,
          position: "bottom",
        });
        return;
      }

      if (invocation.actionId.startsWith("paseo/workspace.pane.focus.")) {
        const direction = parsePaneDirection(invocation.actionId);
        if (direction) {
          const adjacentPaneId = findAdjacentPane(workspaceLayout.root, focusedPane.id, direction);
          if (adjacentPaneId) {
            focusWorkspacePane(persistenceKey, adjacentPaneId);
          }
        }
        return;
      }

      if (invocation.actionId.startsWith("paseo/workspace.pane.move-tab.")) {
        const direction = parsePaneDirection(invocation.actionId);
        if (direction) {
          const activePaneTabId = focusedPaneTabState.activeTabId;
          const adjacentPaneId = findAdjacentPane(workspaceLayout.root, focusedPane.id, direction);
          if (activePaneTabId && adjacentPaneId) {
            paneFocusSuppressedRef.current = true;
            moveWorkspaceTabToPane(persistenceKey, activePaneTabId, adjacentPaneId);
            requestAnimationFrame(() => {
              paneFocusSuppressedRef.current = false;
            });
          }
        }
        return;
      }

      if (invocation.actionId === "paseo/workspace.pane.close") {
        void handleClosePane(focusedPane.id);
        return;
      }

      return DECLINED;
    },
    [
      focusWorkspacePane,
      handleClosePane,
      handleCreateEmptySplit,
      moveWorkspaceTabToPane,
      persistenceKey,
      focusedPaneTabState.activeTabId,
      focusedPaneTabState.pane,
      toggleFocusMode,
      workspaceLayout,
    ],
  );

  // Shared by every handler below: these actions only exist on a focused workspace route.
  const workspaceActionsEnabled = isFocusedWorkspaceRoute({
    isRouteFocused,
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
  });

  const workspaceHandlerOptions = { enabled: workspaceActionsEnabled };
  useActionHandler(
    [
      "paseo/workspace.tab.close-current",
      "paseo/workspace.tab.navigate.index",
      "paseo/workspace.tab.previous",
      "paseo/workspace.tab.next",
      "paseo/workspace.terminal.new",
      "paseo/workspace.tab.menu.open",
    ],
    handleWorkspaceTabAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    [
      "paseo/workspace.tab.target.agent",
      "paseo/workspace.tab.target.browser",
      "paseo/workspace.tab.target.changes",
      "paseo/workspace.tab.target.files",
    ],
    handleWorkspaceDirectTargetAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    Object.keys(PANEL_OPEN_ACTIONS),
    handleWorkspacePanelOpenAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    [
      "paseo/workspace.tab.rename-current",
      "paseo/workspace.tab.reload-current",
      "paseo/workspace.tab.copy-resume-command",
      "paseo/workspace.tab.copy-id",
    ],
    handleWorkspaceCurrentTabMetadataAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    ["paseo/workspace.tab.copy-file-path", "paseo/workspace.tab.reveal-in-files"],
    handleWorkspaceCurrentTabFileAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    [
      "paseo/workspace.tab.close-left",
      "paseo/workspace.tab.close-right",
      "paseo/workspace.tab.close-others",
    ],
    handleWorkspaceCurrentTabCloseAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    [
      "paseo/workspace.pane.split.right",
      "paseo/workspace.pane.split.down",
      "paseo/workspace.pane.focus.left",
      "paseo/workspace.pane.focus.right",
      "paseo/workspace.pane.focus.up",
      "paseo/workspace.pane.focus.down",
      "paseo/workspace.pane.move-tab.left",
      "paseo/workspace.pane.move-tab.right",
      "paseo/workspace.pane.move-tab.up",
      "paseo/workspace.pane.move-tab.down",
      "paseo/workspace.pane.close",
      "paseo/workspace.focus.toggle",
    ],
    handleWorkspacePaneAction,
    workspaceHandlerOptions,
  );
  useActionHandler(
    ["paseo/sidebar.toggle.right", "paseo/sidebar.toggle.both"],
    handleWorkspaceSidebarAction,
    workspaceHandlerOptions,
  );
  // Gated on the same predicate as the header menu item, so the command center never lists a
  // Show setup entry the menu would hide.
  useActionHandler("paseo/workspace.setup.show", handleOpenSetupTab, {
    enabled: workspaceActionsEnabled && showWorkspaceSetup,
  });
  useActionHandler("paseo/workspace.tab.reopen-closed", handleReopenClosedTab, {
    enabled: workspaceActionsEnabled && canReopenClosedTab,
  });

  const activeTabDescriptor = useMemo(() => activeTab?.descriptor ?? null, [activeTab]);
  const activeFileFields = getWorkspaceFileLocationFields(activeTabDescriptor);
  const activeFilePath = activeFileFields.path;
  const activeFileLineStart = activeFileFields.lineStart;
  const activeFileLineEnd = activeFileFields.lineEnd;
  const activeFileLocation = useMemo<WorkspaceFileLocation | null>(
    () =>
      buildWorkspaceFileLocation({
        path: activeFilePath,
        lineStart: activeFileLineStart,
        lineEnd: activeFileLineEnd,
      }),
    [activeFileLineEnd, activeFileLineStart, activeFilePath],
  );
  const shouldRenderDesktopPaneFallback = useMemo(
    () => !isMobile && !canRenderDesktopPaneSplits,
    [isMobile, canRenderDesktopPaneSplits],
  );
  useEffect(() => {
    if (!isRouteFocused || isNative || typeof document === "undefined" || activeTabDescriptor) {
      return;
    }
    document.title = "Workspace";
  }, [activeTabDescriptor, isRouteFocused]);
  const buildPaneContentModel = useCallback(
    (input: {
      tab: WorkspaceTabDescriptor;
      paneId?: string | null;
      focusPaneBeforeOpen?: boolean;
      host?: PaneHost;
      /** Overrides the guarded tab close, for a host that closes the tab its own way. */
      onCloseCurrentTab?: () => void;
    }) =>
      buildWorkspacePaneContentModel({
        tab: input.tab,
        normalizedServerId,
        normalizedWorkspaceId,
        host:
          input.host ??
          (input.paneId !== null && input.paneId === explorerSidebarPaneId ? "explorer" : "main"),
        panelRevision: panelRevisions?.[input.tab.tabId] ?? 0,
        onOpenTab: (target) => {
          if (!persistenceKey) {
            return;
          }
          const tabId = revealWorkspaceChildTab(
            persistenceKey,
            target,
            input.tab.tabId,
            paneLocalPlacement(input.focusPaneBeforeOpen ? input.paneId : null),
          );
          if (tabId) {
            navigateToTabId(tabId);
          }
        },
        onOpenPreferredTarget: (target, source) => {
          if (!persistenceKey) return;
          openPreferredWorkspacePreview({
            workspaceKey: persistenceKey,
            serverId: normalizedServerId,
            workspaceId: normalizedWorkspaceId,
            explorerSidebarPaneId,
            lastMainPaneId,
            target,
            source,
            preferences: openInSidePane,
          });
        },
        onOpenTargetToSide:
          canRenderDesktopPaneSplits &&
          input.paneId !== null &&
          input.paneId === explorerSidebarPaneId
            ? (target) => {
                if (!persistenceKey) return;
                openWorkspaceTargetBeside({
                  workspaceKey: persistenceKey,
                  target,
                  parentTabId: input.tab.tabId,
                });
              }
            : undefined,
        onCloseCurrentTab:
          input.onCloseCurrentTab ??
          (() => {
            void handleCloseTabById(input.tab.tabId);
          }),
        onRetargetCurrentTab: (target) => {
          if (!persistenceKey) {
            return;
          }
          replaceWorkspaceTabTarget(persistenceKey, input.tab.tabId, target);
        },
        onSetCurrentTabState: (state) => {
          if (persistenceKey) {
            setWorkspaceTabState(persistenceKey, input.tab.tabId, state);
          }
        },
        onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => {
          handleOpenWorkspaceFileFromPane({
            request,
            paneId: input.paneId,
            parentTabId: input.tab.tabId,
            focusPaneBeforeOpen: input.focusPaneBeforeOpen,
          });
        },
        onOpenImportSheet: openImportSheet,
      }),
    [
      handleCloseTabById,
      panelRevisions,
      handleOpenWorkspaceFileFromPane,
      navigateToTabId,
      normalizedServerId,
      normalizedWorkspaceId,
      canRenderDesktopPaneSplits,
      openImportSheet,
      openInSidePane,
      revealWorkspaceChildTab,
      persistenceKey,
      replaceWorkspaceTabTarget,
      setWorkspaceTabState,
      explorerSidebarPaneId,
      lastMainPaneId,
    ],
  );
  const focusedPaneId = useMemo(
    () => focusedPaneTabState.pane?.id ?? null,
    [focusedPaneTabState.pane],
  );
  const focusedPaneTabIds = useMemo(() => tabs.map((tab) => tab.tabId), [tabs]);
  const modifiedFocusedPaneTabIds = useModifiedPanelTabIds({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    tabIds: focusedPaneTabIds,
  });
  const focusedPaneTabDescriptorMap = useStableTabDescriptorMap(tabs);
  const { mountedTabIds: mountedFocusedPaneTabIdsSet } = useMountedTabSet({
    activeTabId,
    allTabIds: focusedPaneTabIds,
    retainedTabIds: modifiedFocusedPaneTabIds,
    cap: 3,
  });
  const mountedFocusedPaneTabIds = useMemo(
    () => focusedPaneTabIds.filter((tabId) => mountedFocusedPaneTabIdsSet.has(tabId)),
    [focusedPaneTabIds, mountedFocusedPaneTabIdsSet],
  );
  const buildMobilePaneContentModel = useCallback(
    function buildMobilePaneContentModel(input: {
      paneId: string | null;
      tab: WorkspaceTabDescriptor;
    }) {
      return buildPaneContentModel({
        tab: input.tab,
        paneId: input.paneId,
        focusPaneBeforeOpen: false,
      });
    },
    [buildPaneContentModel],
  );
  const buildSheetPaneContentModel = useCallback(
    function buildSheetPaneContentModel(tab: WorkspaceTabDescriptor, closeCurrentTab: () => void) {
      return buildPaneContentModel({
        tab,
        paneId: null,
        focusPaneBeforeOpen: false,
        host: "sheet",
        onCloseCurrentTab: closeCurrentTab,
      });
    },
    [buildPaneContentModel],
  );
  const sheetPaneHost = useMemo<SheetPaneHost | null>(
    () =>
      persistenceKey
        ? {
            workspaceKey: persistenceKey,
            serverId: normalizedServerId,
            workspaceId: normalizedWorkspaceId,
            isWorkspaceFocused: isPaneRouteFocused,
            buildContent: buildSheetPaneContentModel,
          }
        : null,
    [
      buildSheetPaneContentModel,
      isPaneRouteFocused,
      normalizedServerId,
      normalizedWorkspaceId,
      persistenceKey,
    ],
  );
  const handleFocusPane = useStableEvent(function handleFocusPane(paneId: string) {
    if (!persistenceKey || paneFocusSuppressedRef.current) {
      return;
    }
    focusWorkspacePane(persistenceKey, paneId);
  });
  const workspaceScreenGate = renderWorkspaceRouteGate({
    serverId: normalizedServerId,
    state: displayedWorkspaceRouteState,
    isRouteFocused,
    actions: {
      onRetryHost: handleRetryHost,
      onManageHost: handleManageHost,
      onDismissMissingWorkspace: handleDismissMissingWorkspace,
      onUnarchiveWorkspace: workspaceRecovery.unarchive,
      onRetryRecoveryInspection: workspaceRecovery.retryInspection,
    },
  });
  const gatedWorkspaceScreen = renderWorkspaceScreenGateShell({
    gate: workspaceScreenGate,
    workspaceKey: persistenceKey,
    switchDestination: workspaceSwitchDestination,
  });

  const { contentSwitchDestination, scopedActiveTabSwitchDestination } =
    useWorkspaceSwitchContentScopes({
      workspaceSwitchDestination,
      hasGate: gatedWorkspaceScreen !== null,
      routeStateKind: displayedWorkspaceRouteState.kind,
      isMissingWorkspaceDirectory,
      activeTabDescriptor,
      hasHydratedLayout: hasHydratedWorkspaceLayoutStore,
      hasHydratedAgents,
      hasLoadedTerminals: terminalsQuery.isSuccess,
    });

  const content = renderWorkspaceContent({
    isMissingWorkspaceDirectory,
    activeTabDescriptor,
    hasHydratedWorkspaceLayoutStore,
    hasHydratedAgents,
    hasLoadedTerminals: terminalsQuery.isSuccess,
    mountedFocusedPaneTabIds,
    focusedPaneTabDescriptorMap,
    isRouteFocused: isPaneRouteFocused,
    focusedPaneId,
    paneFocusSuspended: effectivePaneFocusSuspended,
    onFocusPane: handleFocusPane,
    buildMobilePaneContentModel,
    contentSwitchDestination,
    activeTabSwitchDestination: scopedActiveTabSwitchDestination,
  });

  const buildDesktopPaneContentModel = useCallback(
    function buildDesktopPaneContentModel(input: { paneId: string; tab: WorkspaceTabDescriptor }) {
      return buildPaneContentModel({
        tab: input.tab,
        paneId: input.paneId,
        focusPaneBeforeOpen: !isMobile,
      });
    },
    [buildPaneContentModel, isMobile],
  );

  const desktopTabRowItems = useMemo<WorkspaceDesktopTabRowItem[]>(
    () =>
      tabs.map((tab) => ({
        tab,
        isActive: tab.tabId === activeTabDescriptor?.tabId,
        isCloseHovered: hoveredCloseTabKey === tab.key,
        isClosingTab: closingTabIds.has(tab.tabId),
      })),
    [activeTabDescriptor?.tabId, closingTabIds, hoveredCloseTabKey, tabs],
  );

  const handleSplitPane = useCallback(
    function handleSplitPane(input: {
      tabId: string;
      targetPaneId: string;
      position: "left" | "right" | "top" | "bottom";
    }) {
      if (!persistenceKey) {
        return;
      }
      splitWorkspacePane(persistenceKey, input);
    },
    [persistenceKey, splitWorkspacePane],
  );

  const handleMoveTabToPane = useCallback(
    function handleMoveTabToPane(tabId: string, toPaneId: string) {
      if (!persistenceKey) {
        return;
      }
      moveWorkspaceTabToPane(persistenceKey, tabId, toPaneId);
    },
    [moveWorkspaceTabToPane, persistenceKey],
  );

  const handleResizePaneSplit = useCallback(
    function handleResizePaneSplit(groupId: string, sizes: number[]) {
      if (!persistenceKey) {
        return;
      }
      resizeWorkspaceSplit(persistenceKey, groupId, sizes);
    },
    [persistenceKey, resizeWorkspaceSplit],
  );

  const handleReorderTabsInPane = useCallback(
    function handleReorderTabsInPane(paneId: string, tabIds: string[]) {
      if (!persistenceKey) {
        return;
      }
      reorderWorkspaceTabsInPane(persistenceKey, paneId, tabIds);
    },
    [persistenceKey, reorderWorkspaceTabsInPane],
  );

  const handleReorderTabsInFocusedPane = useCallback(
    (nextTabs: WorkspaceTabDescriptor[]) => {
      if (!focusedPaneId) {
        return;
      }
      handleReorderTabsInPane(
        focusedPaneId,
        nextTabs.map((tab) => tab.tabId),
      );
    },
    [focusedPaneId, handleReorderTabsInPane],
  );

  const containerStyle = useMemo(() => [styles.container, styles.containerWorkspaceBackground], []);

  const workspaceRunControls = resolveWorkspaceRunControls({
    scriptCount: workspaceScripts.length,
    launches: workspaceLaunches,
    launchManagementAvailable: workspaceLaunchManagementAvailable,
  });

  const explorerControls = useWorkspaceExplorerControls({
    hasWorkspace: !!workspaceDirectory,
    compact: isMobile,
    focusMode: desktopFocusModeEnabled,
    expanded: isExplorerSidebarShowing,
    onToggle: handleToggleExplorerSidebar,
  });
  const headerRight = useMemo(
    () => (
      <View
        style={[styles.headerRight, isMobile ? styles.headerRightCompact : styles.headerRightWide]}
      >
        {workspaceActionsInBar ? null : <HostRefusalHeaderButton serverId={normalizedServerId} />}
        <PluginHeaderButtons serverId={normalizedServerId} workspaceId={normalizedWorkspaceId} />
        <WorkspaceRunControlsButton
          visible={workspaceRunControls.visible}
          actions={scriptActions}
          serverId={normalizedServerId}
          workspaceId={normalizedWorkspaceId}
          scripts={workspaceScripts}
          launches={workspaceRunControls.launches}
          liveTerminalIds={liveTerminalIds}
          onScriptTerminalStarted={handleScriptTerminalStarted}
          onViewTerminal={handleViewScriptTerminal}
          onOpenUrlInBrowserTab={handleOpenUrlInBrowserTab}
        />
        {workspaceDirectory ? (
          <WorkspaceOpenInEditorButton
            serverId={normalizedServerId}
            cwd={workspaceDirectory}
            projectId={workspaceDescriptor?.projectId ?? null}
            activeFile={activeFileLocation}
            hideLabels
          />
        ) : null}
        {workspaceDirectory ? (
          <>
            <WorkspaceActions
              serverId={normalizedServerId}
              workspaceId={normalizedWorkspaceId}
              cwd={workspaceDirectory}
            />
            {workspaceActionsInBar ? null : explorerControls.headerAction}
          </>
        ) : null}
      </View>
    ),
    [
      workspaceScripts,
      workspaceRunControls,
      normalizedServerId,
      normalizedWorkspaceId,
      workspaceDirectory,
      activeFileLocation,
      liveTerminalIds,
      scriptActions,
      handleScriptTerminalStarted,
      handleViewScriptTerminal,
      handleOpenUrlInBrowserTab,
      workspaceDescriptor?.projectId,
      explorerControls.headerAction,
      workspaceActionsInBar,
      isMobile,
    ],
  );

  const showScreenHeader = useMemo(
    () => shouldShowWorkspaceScreenHeader({ isFocusModeEnabled, isMobile }),
    [isFocusModeEnabled, isMobile],
  );
  const createTerminalDisabled = useMemo(
    () => createTerminalMutation.isPending || pendingTerminalCreateInput !== null,
    [createTerminalMutation.isPending, pendingTerminalCreateInput],
  );
  const showCreateBrowserTab = getIsElectron();
  const newTabLauncher = useMemo<NewTabLauncher>(
    () => ({
      showChanges: isGitCheckout,
      showPullRequest: hasPullRequest,
      showBrowser: showCreateBrowserTab,
      terminalDisabled: createTerminalDisabled,
      launch: launchWorkspaceTab,
    }),
    [
      createTerminalDisabled,
      hasPullRequest,
      isGitCheckout,
      launchWorkspaceTab,
      showCreateBrowserTab,
    ],
  );
  const focusedPaneIdOrUndefined = useMemo(() => focusedPaneId ?? undefined, [focusedPaneId]);
  const workspaceFloatingPanelPortalHostName = useMemo(
    () =>
      `${WORKSPACE_FLOATING_PANEL_PORTAL_HOST_PREFIX}:${normalizedServerId}:${normalizedWorkspaceId}`,
    [normalizedServerId, normalizedWorkspaceId],
  );
  const renderWorkspaceScreenHeader = useCallback(
    () =>
      showScreenHeader ? (
        <ScreenHeader
          left={
            <>
              <SidebarMenuToggle />
              <WorkspaceHeaderTitleBar
                isLoading={isWorkspaceHeaderLoading}
                title={workspaceHeaderTitle}
                subtitle={workspaceHeaderSubtitle}
                isSubtitleDistinct={isWorkspaceHeaderSubtitleDistinct}
                currentBranchName={currentBranchName}
                normalizedServerId={normalizedServerId}
                normalizedWorkspaceId={normalizedWorkspaceId}
                showWorkspaceSetup={showWorkspaceSetup}
                importAgentDisabled={!canOpenImportSheet}
                copyPathDisabled={!workspaceDirectory}
                onOpenImportSheet={openImportSheet}
                onCopyWorkspacePath={handleCopyWorkspacePath}
                onCopyBranchName={handleCopyBranchName}
                onOpenSetupTab={handleOpenSetupTab}
              />
            </>
          }
          right={headerRight}
        />
      ) : null,
    [
      canOpenImportSheet,
      currentBranchName,
      handleCopyBranchName,
      handleCopyWorkspacePath,
      handleOpenSetupTab,
      headerRight,
      isWorkspaceHeaderLoading,
      normalizedServerId,
      normalizedWorkspaceId,
      openImportSheet,
      showScreenHeader,
      showWorkspaceSetup,
      workspaceDirectory,
      workspaceHeaderSubtitle,
      workspaceHeaderTitle,
      isWorkspaceHeaderSubtitleDistinct,
    ],
  );
  const compactHeaderScripts = useMemo(
    () => ({
      actions: scriptActions,
      scripts: workspaceScripts,
      liveTerminalIds,
      onViewTerminal: handleViewScriptTerminal,
      onOpenUrlInBrowserTab: handleOpenUrlInBrowserTab,
    }),
    [
      workspaceScripts,
      liveTerminalIds,
      scriptActions,
      handleViewScriptTerminal,
      handleOpenUrlInBrowserTab,
    ],
  );
  const compactHeaderLaunches = useMemo(
    () => ({
      serverId: normalizedServerId,
      workspaceId: normalizedWorkspaceId,
      launches: workspaceRunControls.launches,
      liveTerminalIds,
      onLaunchTerminalStarted: handleScriptTerminalStarted,
      onViewTerminal: handleViewScriptTerminal,
      onOpenUrlInBrowserTab: handleOpenUrlInBrowserTab,
    }),
    [
      normalizedServerId,
      normalizedWorkspaceId,
      workspaceRunControls,
      liveTerminalIds,
      handleScriptTerminalStarted,
      handleViewScriptTerminal,
      handleOpenUrlInBrowserTab,
    ],
  );
  const renderWorkspaceTabSwitcher = useCallback(
    ({
      tabs: headerTabs,
      activeTabKey: headerActiveTabKey,
      actions,
    }: WorkspaceCompactHeaderTabs) => {
      return (
        <MobileWorkspaceTabSwitcher
          paneId={actions.pane?.id}
          tabs={headerTabs}
          activeTabKey={headerActiveTabKey}
          normalizedServerId={normalizedServerId}
          normalizedWorkspaceId={normalizedWorkspaceId}
          onSelectSwitcherTab={handleSelectSwitcherTab}
          createTerminalDisabled={createTerminalDisabled}
          onCreateDraftTab={handleCreateDraftTab}
          onCreateTerminal={handleCreateTerminal}
          onCopyResumeCommand={handleCopyResumeCommand}
          onCopyAgentId={handleCopyAgentId}
          onCopyTerminalId={handleCopyTerminalId}
          onReloadAgent={handleReloadAgent}
          onRenameTab={handleRenameTab}
          onCloseTab={handleCloseTabById}
          onCloseTabsAbove={actions.closeAbove}
          onCloseTabsBelow={actions.closeBelow}
          onCloseOtherTabs={actions.closeOthers}
        />
      );
    },
    [
      normalizedServerId,
      normalizedWorkspaceId,
      handleSelectSwitcherTab,
      createTerminalDisabled,
      handleCreateDraftTab,
      handleCreateTerminal,
      handleCopyResumeCommand,
      handleCopyAgentId,
      handleCopyTerminalId,
      handleReloadAgent,
      handleRenameTab,
      handleCloseTabById,
    ],
  );
  // Without a pane's tabs (above a split) the header carries workspace controls only: split panes
  // keep their tab rails.
  const renderCompactWorkspaceHeader = useCallback(
    (paneTabs: WorkspaceCompactHeaderTabs | null, actionsOnly = false) => {
      const tabSwitcher = paneTabs ? renderWorkspaceTabSwitcher(paneTabs) : null;
      return (
        <CompactWorkspaceHeader
          headerVariant={actionsOnly ? "full" : "compact"}
          isRouteFocused={isRouteFocused}
          isCompact={isMobile}
          tabSwitcher={tabSwitcher}
          inDesktopTitlebar={explorerControls.inDesktopTitlebar}
          explorerAction={explorerControls.compactAction}
          isLoading={isWorkspaceHeaderLoading}
          title={workspaceHeaderTitle}
          subtitle={workspaceHeaderSubtitle}
          isSubtitleDistinct={isWorkspaceHeaderSubtitleDistinct}
          serverId={normalizedServerId}
        >
          <WorkspaceHeaderMenuMobile
            pane={paneTabs?.actions.pane}
            onExitFocusMode={isFocusModeEnabled ? toggleFocusMode : undefined}
            normalizedServerId={normalizedServerId}
            normalizedWorkspaceId={normalizedWorkspaceId}
            launches={compactHeaderLaunches}
            scripts={compactHeaderScripts}
            currentBranchName={currentBranchName}
            showWorkspaceSetup={showWorkspaceSetup}
            showCreateBrowserTab={showCreateBrowserTab}
            createTerminalDisabled={createTerminalDisabled}
            canReopenClosedTab={canReopenClosedTab}
            onReopenClosedTab={handleReopenClosedTab}
            importAgentDisabled={!canOpenImportSheet}
            copyPathDisabled={!workspaceDirectory}
            onCreateTerminalWithProfile={handleCreateTerminalWithProfile}
            onCreateBrowser={handleCreateBrowserTab}
            onOpenImportSheet={openImportSheet}
            onCopyWorkspacePath={handleCopyWorkspacePath}
            onCopyBranchName={handleCopyBranchName}
            onOpenSetupTab={handleOpenSetupTab}
          />
        </CompactWorkspaceHeader>
      );
    },
    [
      renderWorkspaceTabSwitcher,
      explorerControls.inDesktopTitlebar,
      explorerControls.compactAction,
      isFocusModeEnabled,
      toggleFocusMode,
      canOpenImportSheet,
      canReopenClosedTab,
      compactHeaderLaunches,
      compactHeaderScripts,
      createTerminalDisabled,
      currentBranchName,
      handleCopyBranchName,
      handleCopyWorkspacePath,
      handleCreateBrowserTab,
      handleCreateTerminalWithProfile,
      handleOpenSetupTab,
      handleReopenClosedTab,
      isMobile,
      isRouteFocused,
      isWorkspaceHeaderLoading,
      isWorkspaceHeaderSubtitleDistinct,
      normalizedServerId,
      normalizedWorkspaceId,
      openImportSheet,
      showCreateBrowserTab,
      showWorkspaceSetup,
      workspaceDirectory,
      workspaceHeaderSubtitle,
      workspaceHeaderTitle,
    ],
  );
  const workspaceCompactHeaderTabs = {
    tabs,
    activeTabKey,
    actions: {
      closeAbove: handleCloseTabsToLeft,
      closeBelow: handleCloseTabsToRight,
      closeOthers: handleCloseOtherTabs,
    },
  };
  const compactWorkspaceHeader = renderCompactWorkspaceHeader(workspaceCompactHeaderTabs);
  const centerColumnCompactHeader = compactWorkspaceHeader;
  const fullWorkspaceActions = renderCompactWorkspaceHeader(workspaceCompactHeaderTabs, true);
  const workspacePanelKey = `${normalizedServerId}:${normalizedWorkspaceId}`;
  const compactHeaderLayout = resolveCompactHeaderLayout({
    header: compactWorkspaceHeader,
    activeTab: activeTabDescriptor,
    composerFullscreen: useComposerTabFullscreen(workspacePanelKey, activeTabId),
  });
  const hideCompactSplitHeader = isMobile && compactHeaderLayout.header === null;
  const desktopSplitContent = useMemo(() => {
    if (
      !canRenderDesktopPaneSplits ||
      !workspaceLayout ||
      !persistenceKey ||
      isMissingWorkspaceDirectory
    ) {
      return null;
    }
    return (
      <SplitContainer
        layout={workspaceLayout}
        renderMainHeader={renderWorkspaceScreenHeader}
        renderCompactHeader={renderCompactWorkspaceHeader}
        focusModeEnabled={desktopFocusModeEnabled}
        compact={isMobile}
        hideCompactHeader={hideCompactSplitHeader}
        onExitFocusMode={toggleFocusMode}
        workspaceKey={persistenceKey}
        normalizedServerId={normalizedServerId}
        normalizedWorkspaceId={normalizedWorkspaceId}
        isWorkspaceFocused={isPaneRouteFocused}
        uiTabs={uiTabs}
        hoveredCloseTabKey={hoveredCloseTabKey}
        setHoveredCloseTabKey={setHoveredCloseTabKey}
        closingTabIds={closingTabIds}
        onNavigateTab={navigateToTabId}
        onCloseTab={handleCloseTabById}
        onCopyResumeCommand={handleCopyResumeCommand}
        onCopyAgentId={handleCopyAgentId}
        onCopyTerminalId={handleCopyTerminalId}
        onReloadAgent={handleReloadAgent}
        onRenameTab={handleRenameTab}
        onCloseTabsToLeft={handleCloseTabsToLeftInPane}
        onCloseTabsToRight={handleCloseTabsToRightInPane}
        onCloseOtherTabs={handleCloseOtherTabsInPane}
        onCreateNewTab={handleCreateNewTab}
        buildPaneContentModel={buildDesktopPaneContentModel}
        onFocusPane={handleFocusPane}
        onSplitPane={handleSplitPane}
        onSplitPaneEmpty={handleCreateEmptySplit}
        onMoveTabToPane={handleMoveTabToPane}
        onSelectTabInPane={selectTabInPane}
        onResizeSplit={handleResizePaneSplit}
        onReorderTabsInPane={handleReorderTabsInPane}
      />
    );
  }, [
    canRenderDesktopPaneSplits,
    workspaceLayout,
    isMissingWorkspaceDirectory,
    renderWorkspaceScreenHeader,
    renderCompactWorkspaceHeader,
    persistenceKey,
    desktopFocusModeEnabled,
    isMobile,
    hideCompactSplitHeader,
    toggleFocusMode,
    normalizedServerId,
    normalizedWorkspaceId,
    isPaneRouteFocused,
    uiTabs,
    hoveredCloseTabKey,
    closingTabIds,
    navigateToTabId,
    handleCloseTabById,
    handleCopyResumeCommand,
    handleCopyAgentId,
    handleCopyTerminalId,
    handleReloadAgent,
    handleRenameTab,
    handleCloseTabsToLeftInPane,
    handleCloseTabsToRightInPane,
    handleCloseOtherTabsInPane,
    handleCreateNewTab,
    buildDesktopPaneContentModel,
    handleFocusPane,
    handleSplitPane,
    handleCreateEmptySplit,
    handleMoveTabToPane,
    selectTabInPane,
    handleResizePaneSplit,
    handleReorderTabsInPane,
  ]);
  const rendersDesktopSplitContent = desktopSplitContent !== null;
  const workspaceBody = desktopSplitContent ?? content;

  const workspacePanelTabIds = useMemo(
    () => [...uiTabs.map((tab) => tab.tabId), ...sheets.map((sheet) => sheet.tab.tabId)],
    [uiTabs, sheets],
  );
  const createFallbackTab = useCallback(
    () => handleCreateNewTab({ paneId: focusedPaneIdOrUndefined }),
    [handleCreateNewTab, focusedPaneIdOrUndefined],
  );
  const ownsFallbackKeyboardShortcuts = useMemo(
    () => shouldRenderDesktopPaneFallback && isRouteFocused,
    [shouldRenderDesktopPaneFallback, isRouteFocused],
  );
  useWorkspaceNewTabKeyboardAction({
    ownsKeyboardShortcuts: ownsFallbackKeyboardShortcuts,
    createNewTab: createFallbackTab,
  });

  const centerColumnChromeState = resolveCenterColumnChromeState({
    isMobile,
    rendersDesktopSplitContent,
    isExplorerSidebarShowing,
    desktopFocusModeEnabled,
    compactHeaderFloating: compactHeaderLayout.floating,
  });
  const workspaceScreenHeader =
    centerColumnChromeState.headerMode === "adaptive" ? renderWorkspaceScreenHeader() : null;
  const centerColumnHeader = useMemo(() => {
    if (centerColumnChromeState.headerMode === "none") return null;
    if (centerColumnChromeState.headerMode === "compact") return compactHeaderLayout.header;
    return (
      <AdaptiveWorkspaceChrome compactHeader={centerColumnCompactHeader}>
        {fullWorkspaceActions}
        {workspaceScreenHeader}

        {shouldRenderDesktopPaneFallback ? (
          <NewTabLauncherProvider value={newTabLauncher}>
            <WorkspaceDesktopTabsRow
              paneId={focusedPaneIdOrUndefined}
              ownsKeyboardShortcuts={false}
              isFocused={isRouteFocused}
              tabs={desktopTabRowItems}
              normalizedServerId={normalizedServerId}
              normalizedWorkspaceId={normalizedWorkspaceId}
              setHoveredCloseTabKey={setHoveredCloseTabKey}
              onNavigateTab={navigateToTabId}
              onCloseTab={handleCloseTabById}
              onCopyResumeCommand={handleCopyResumeCommand}
              onCopyAgentId={handleCopyAgentId}
              onCopyTerminalId={handleCopyTerminalId}
              onReloadAgent={handleReloadAgent}
              onRenameTab={handleRenameTab}
              onCloseTabsToLeft={handleCloseTabsToLeft}
              onCloseTabsToRight={handleCloseTabsToRight}
              onCloseOtherTabs={handleCloseOtherTabs}
              onCreateNewTab={handleCreateNewTab}
              onReorderTabs={handleReorderTabsInFocusedPane}
              focusModeEnabled={desktopFocusModeEnabled}
              onExitFocusMode={toggleFocusMode}
              availableWidth={centerChrome.tabRailWidth}
            />
          </NewTabLauncherProvider>
        ) : null}
      </AdaptiveWorkspaceChrome>
    );
  }, [
    centerColumnChromeState.headerMode,
    compactHeaderLayout.header,
    centerColumnCompactHeader,
    fullWorkspaceActions,
    workspaceScreenHeader,
    shouldRenderDesktopPaneFallback,
    newTabLauncher,
    focusedPaneIdOrUndefined,
    isRouteFocused,
    desktopTabRowItems,
    normalizedServerId,
    normalizedWorkspaceId,
    navigateToTabId,
    handleCloseTabById,
    handleCopyResumeCommand,
    handleCopyAgentId,
    handleCopyTerminalId,
    handleReloadAgent,
    handleRenameTab,
    handleCloseTabsToLeft,
    handleCloseTabsToRight,
    handleCloseOtherTabs,
    handleCreateNewTab,
    handleReorderTabsInFocusedPane,
    desktopFocusModeEnabled,
    toggleFocusMode,
    centerChrome.tabRailWidth,
  ]);
  const compactSheets = useMemo(
    () => (isMobile ? <SheetTabs onCloseTab={handleCloseTabById} /> : null),
    [isMobile, handleCloseTabById],
  );

  // Compact sheets escape to the app overlay host, above both sidebars.
  const workspaceCenterColumn = (
    <WorkspaceCenterColumn
      corners={centerColumnChromeState.corners}
      header={centerColumnHeader}
      floating={centerColumnChromeState.floating}
      headerHeight={centerChrome.headerHeight}
      sheets={compactSheets}
    >
      {workspaceBody}
    </WorkspaceCenterColumn>
  );

  const explorerPane = useMemo(
    () =>
      workspaceLayout && explorerSidebarPaneId
        ? findPaneById(workspaceLayout.root, explorerSidebarPaneId)
        : null,
    [workspaceLayout, explorerSidebarPaneId],
  );

  const sharedExplorer = useMemo(() => {
    if (!explorerPane || !persistenceKey) return null;
    const dock = (
      <ExplorerSidebarDock
        pane={explorerPane}
        uiTabs={uiTabs}
        normalizedServerId={normalizedServerId}
        normalizedWorkspaceId={normalizedWorkspaceId}
        isWorkspaceFocused={isPaneRouteFocused}
        paneFocusSuspended={effectivePaneFocusSuspended}
        closingTabIds={closingTabIds}
        hoveredCloseTabKey={hoveredCloseTabKey}
        setHoveredCloseTabKey={setHoveredCloseTabKey}
        onSelectTab={selectTabInPane}
        onCloseTab={handleCloseTabById}
        onCreateNewTab={handleCreateNewTab}
        onCopyResumeCommand={handleCopyResumeCommand}
        onCopyAgentId={handleCopyAgentId}
        onCopyTerminalId={handleCopyTerminalId}
        onReloadAgent={handleReloadAgent}
        onRenameTab={handleRenameTab}
        onCloseTabsToLeft={handleCloseTabsToLeftInPane}
        onCloseTabsToRight={handleCloseTabsToRightInPane}
        onCloseOtherTabs={handleCloseOtherTabsInPane}
        onExitFocusMode={toggleFocusMode}
        onReorderTabsInPane={handleReorderTabsInPane}
        buildPaneContentModel={buildDesktopPaneContentModel}
        headerAction={explorerControls.dockAction}
      />
    );
    return (
      <ExplorerFrame isWorkspaceActive={isRouteFocused} persistenceKey={persistenceKey}>
        {dock}
      </ExplorerFrame>
    );
  }, [
    explorerPane,
    persistenceKey,
    uiTabs,
    normalizedServerId,
    normalizedWorkspaceId,
    isRouteFocused,
    isPaneRouteFocused,
    effectivePaneFocusSuspended,
    closingTabIds,
    hoveredCloseTabKey,
    selectTabInPane,
    handleCloseTabById,
    handleCreateNewTab,
    handleCopyResumeCommand,
    handleCopyAgentId,
    handleCopyTerminalId,
    handleReloadAgent,
    handleRenameTab,
    handleCloseTabsToLeftInPane,
    handleCloseTabsToRightInPane,
    handleCloseOtherTabsInPane,
    toggleFocusMode,
    handleReorderTabsInPane,
    buildDesktopPaneContentModel,
    explorerControls.dockAction,
  ]);

  const { revealDirectory } = useFileExplorerActions({
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    workspaceRoot: workspaceDirectory,
  });
  const openMarkdownFile = useStableEvent((location: WorkspaceFileLocation) => {
    handleOpenPreferredAssistantFile({ location, parentTabId: activeTabId });
  });
  const openMarkdownDirectory = useStableEvent((directoryPath: string) => {
    void revealDirectory(directoryPath);
    openExplorerSidebarView({
      isCompact: isMobile,
      workspaceKey: persistenceKey,
      view: "files",
    });
  });
  const openMarkdownOutsideDirectory = useOpenOutsideWorkspaceFolder(normalizedServerId);
  const markdownPathOpener = useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile: openMarkdownFile,
        openDirectory: openMarkdownDirectory,
        openOutsideDirectory: openMarkdownOutsideDirectory,
      }),
    [
      workspaceDirectory,
      client,
      openMarkdownFile,
      openMarkdownDirectory,
      openMarkdownOutsideDirectory,
    ],
  );
  useEffect(() => {
    if (!isRouteFocused) markdownPathOpener.cancel();
    return () => markdownPathOpener.cancel();
  }, [markdownPathOpener, isRouteFocused, activeTabId]);
  const openMarkdownPath = useStableEvent(
    (target: InlinePathTarget, disposition: OpenFileDisposition) => {
      if (isRouteFocused) void markdownPathOpener.open(target, disposition);
    },
  );

  const handleWorkspaceLayout = useWorkspaceRootSwitchLayout({
    destination: workspaceSwitchDestination,
    isRouteFocused,
  });
  const renderedWorkspaceScreen = (
    <RenderProfile id="WorkspaceScreenContent">
      <View style={containerStyle}>
        <WorkspaceToastChromeSlot active={isRouteFocused} focusMode={desktopFocusModeEnabled} />
        <WorkspaceDocumentTitleEffectSlot
          tab={activeTabDescriptor}
          serverId={normalizedServerId}
          workspaceId={normalizedWorkspaceId}
          isRouteFocused={isRouteFocused}
        />
        <WorkspacePanelSurface
          launcher={newTabLauncher}
          workspaceKey={workspacePanelKey}
          tabIds={workspacePanelTabIds}
        >
          <FloatingPanelPortalHostNameProvider hostName={workspaceFloatingPanelPortalHostName}>
            <WorkspaceTabDragScope
              layout={workspaceLayout}
              explorerSidebarPaneId={explorerSidebarPaneId}
              allowCrossPane={layoutMode === "split-panes"}
              normalizedServerId={normalizedServerId}
              normalizedWorkspaceId={normalizedWorkspaceId}
              uiTabs={uiTabs}
              onMoveTabToPane={handleMoveTabToPane}
              onReorderTabsInPane={handleReorderTabsInPane}
              onSplitPane={handleSplitPane}
            >
              {explorerControls.titlebarAction}
              {workspaceCenterColumn}
              {sharedExplorer}
            </WorkspaceTabDragScope>
          </FloatingPanelPortalHostNameProvider>
          <FloatingPanelPortalHost name={workspaceFloatingPanelPortalHostName} />
        </WorkspacePanelSurface>
        <ImportSessionSheet
          visible={isRouteFocused && isImportSheetVisible}
          client={client}
          serverId={normalizedServerId}
          cwd={workspaceDirectory}
          workspaceId={normalizedWorkspaceId}
          onClose={closeImportSheet}
          onImportedAgent={handleImportedAgent}
          onImported={navigateToImportedAgent}
        />
        <WorkspaceTabRenameModal
          renamingTab={isRouteFocused ? renamingTab : null}
          onSubmit={handleRenameModalSubmit}
          onClose={handleRenameModalClose}
        />
      </View>
    </RenderProfile>
  );

  return (
    <PostUnarchiveOverlayShell
      isHoldingHandoff={isHoldingHandoff}
      revealHolds={revealHolds}
      overlay={gatedWorkspaceScreen}
      workspaceKey={persistenceKey}
      sheetPaneHost={sheetPaneHost}
      onLayout={handleWorkspaceLayout}
    >
      <WorkspaceMarkdownLinks
        workspace={workspaceDescriptor}
        client={client}
        serverId={normalizedServerId}
        workspaceId={normalizedWorkspaceId}
        workspaceRoot={workspaceDirectory ?? undefined}
        onOpenWorkspaceFile={openMarkdownPath}
        onOpenBrowserUrl={handleOpenUrlInBrowserTab}
        toast={toast}
      >
        {renderedWorkspaceScreen}
      </WorkspaceMarkdownLinks>
    </PostUnarchiveOverlayShell>
  );
}

/** Keeps mounted workspace chrome hidden beneath the unarchiving gate during layout settle. */
function PostUnarchiveOverlayShell({
  isHoldingHandoff,
  revealHolds,
  overlay,
  workspaceKey,
  sheetPaneHost,
  onLayout,
  children,
}: {
  isHoldingHandoff: boolean;
  revealHolds: PostUnarchiveRevealHolds;
  overlay: ReactNode;
  workspaceKey: string | null;
  sheetPaneHost: Parameters<typeof WorkspaceContentProviders>[0]["sheetPaneHost"];
  onLayout?: ViewProps["onLayout"];
  children: ReactNode;
}) {
  const showContent = !overlay || isHoldingHandoff;
  return (
    <View style={styles.postUnarchiveOverlayHost} onLayout={onLayout}>
      {showContent ? (
        <View
          style={
            isHoldingHandoff
              ? styles.postUnarchiveHiddenContent
              : styles.postUnarchiveVisibleContent
          }
          pointerEvents={isHoldingHandoff ? "none" : "auto"}
          accessibilityElementsHidden={isHoldingHandoff}
          importantForAccessibility={isHoldingHandoff ? "no-hide-descendants" : "auto"}
        >
          <PostUnarchiveRevealHoldsProvider holds={isHoldingHandoff ? revealHolds : null}>
            <WorkspaceContentProviders
              key={workspaceKey}
              workspaceKey={workspaceKey}
              sheetPaneHost={sheetPaneHost}
            >
              {children}
            </WorkspaceContentProviders>
          </PostUnarchiveRevealHoldsProvider>
        </View>
      ) : null}
      {overlay ? <View style={styles.postUnarchiveOverlay}>{overlay}</View> : null}
    </View>
  );
}

/** File links and forge references for every Markdown surface in the workspace. */
function WorkspaceMarkdownLinks({
  workspace,
  children,
  ...fileLinks
}: AssistantFileLinkResolverProviderProps & { workspace: WorkspaceDescriptor | null | undefined }) {
  return (
    <AssistantFileLinkResolverProvider {...fileLinks}>
      <ForgeShorthandProvider
        forge={workspace?.forge}
        remoteUrl={workspace?.gitRuntime?.remoteUrl}
        forgeWeb={workspace?.forgeWeb}
      >
        {children}
      </ForgeShorthandProvider>
    </AssistantFileLinkResolverProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  containerWorkspaceBackground: {
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  threePaneRow: {
    // Keep the Explorer overlay below the workspace sheet host on web as well as native.
    zIndex: 0,
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    alignItems: "stretch",
  },
  centerColumn: {
    flex: 1,
    minHeight: 0,
  },
  headerTitleContainer: {
    flex: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  headerTitleContainerCompact: {
    gap: theme.spacing[1],
  },
  headerTitleContainerWide: {
    gap: theme.spacing[2],
  },
  headerTitleTextGroup: {
    minWidth: 0,
    overflow: "hidden",
    flexShrink: 1,
    justifyContent: "flex-start",
  },
  headerTitleTextGroupCompact: {
    flexGrow: 1,
    flexDirection: "column",
    alignItems: "stretch",
    gap: 0,
  },
  headerTitleTextGroupWide: {
    flexGrow: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  headerTitleSkeleton: {
    width: 220,
    maxWidth: "100%",
    height: 22,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    opacity: 0.25,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
  },
  headerRightCompact: {
    gap: theme.spacing[1],
  },
  headerRightWide: {
    gap: theme.spacing[2],
  },
  compactHeaderMenuCluster: {
    flexDirection: "row",
    alignItems: "center",
  },
  compactHeaderMenuClusterCompact: {
    gap: 0,
  },
  compactHeaderMenuClusterWide: {
    gap: theme.spacing[2],
  },
  newTabActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  newTabActionButton: {
    width: 30,
    height: 30,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface1,
    alignItems: "center",
    justifyContent: "center",
  },
  newTabActionButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  newTabTooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  newTabTooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  newTabTooltipShortcut: {},
  headerMenuProfileIconWrapper: {
    width: 16,
    height: 16,
  },
  tabsContainer: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    flexDirection: "row",
    alignItems: "center",
  },
  tabsScroll: {
    flex: 1,
    minWidth: 0,
  },
  tabsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  tabsActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  centerContent: {
    flex: 1,
    minHeight: 0,
  },
  tab: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    maxWidth: 260,
  },
  tabHandle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 0,
  },
  tabIcon: {
    flexShrink: 0,
  },
  tabActive: {
    backgroundColor: theme.colors.surface2,
  },
  tabHovered: {
    backgroundColor: theme.colors.surface2,
  },
  tabLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  tabLabelWithCloseButton: {
    paddingRight: 0,
  },
  tabLabelActive: {
    color: theme.colors.foreground,
  },
  tabCloseButton: {
    width: 18,
    height: 18,
    marginLeft: 0,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  tabCloseButtonShown: {
    opacity: 1,
  },
  tabCloseButtonHidden: {
    opacity: 0,
  },
  tabCloseButtonActive: {
    backgroundColor: theme.colors.surface3,
  },
  content: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    position: "relative",
  },
  mobileMountedTabSlot: {
    ...StyleSheet.absoluteFill,
  },
  contentPlaceholder: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  postUnarchiveOverlayHost: {
    flex: 1,
    minHeight: 0,
    position: "relative",
    // Isolate the overlay stacking context so the left sidebar overlay stays above gated screens on web.
    zIndex: 0,
  },
  postUnarchiveVisibleContent: {
    flex: 1,
    minHeight: 0,
  },
  postUnarchiveHiddenContent: {
    flex: 1,
    minHeight: 0,
    ...(isWeb ? ({ visibility: "hidden" } as const) : { opacity: 0 }),
  },
  postUnarchiveOverlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 1,
    backgroundColor: theme.colors.surface0,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
