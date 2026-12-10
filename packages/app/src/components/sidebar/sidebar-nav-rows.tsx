import { router } from "expo-router";
import { useCallback, useMemo, useRef } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { selectHostFeature } from "@/runtime/host-features";
import { shownSidebarItems, useSidebarArrangement } from "@/sidebar-nav";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

interface SidebarNavRowProps {
  onBeforeNavigate?: () => void;
}

interface SidebarNavRowsProps extends SidebarNavRowProps {
  /** Style for the group wrapper, which the sidebar owns. */
  style?: StyleProp<ViewStyle>;
}

/** The top-level plugin items the user keeps visible, in display order. */
export function useVisibleSidebarNavItems() {
  const { arrangement } = useSidebarArrangement("wide");
  return useMemo(() => shownSidebarItems(arrangement.header), [arrangement]);
}

/**
 * Top-level sidebar plugin navigation, ordered and filtered by the user's
 * `sidebarNavItems` preference. Renders nothing — not even the group wrapper —
 * when no plugin items are visible.
 */
export function SidebarNavRows({ style, onBeforeNavigate }: SidebarNavRowsProps) {
  const visibleItems = useVisibleSidebarNavItems();
  const groupRef = useRef<View | null>(null);

  if (visibleItems.length === 0) return null;

  return (
    <View ref={groupRef} collapsable={false} style={style}>
      {visibleItems.map((item) => (
        <PluginSidebarItem
          key={item.key}
          group={item.group}
          section="header"
          fallbackAnchorRef={groupRef}
          onBeforeNavigate={onBeforeNavigate}
        />
      ))}
    </View>
  );
}

/** Opens New workspace, in the active workspace's project when its host can make another one. */
export function useOpenNewWorkspace(onBeforeNavigate?: () => void): () => void {
  const activeWorkspaceSelection = useActiveWorkspaceSelection();
  const activeWorkspaceServerId = activeWorkspaceSelection?.serverId ?? null;
  const activeWorkspaceId = activeWorkspaceSelection?.workspaceId ?? null;

  return useCallback(() => {
    onBeforeNavigate?.();
    if (!activeWorkspaceServerId) {
      router.push(buildNewWorkspaceRoute());
      return;
    }

    const sessionState = useSessionStore.getState();
    const activeWorkspace = selectWorkspace(
      sessionState,
      activeWorkspaceServerId,
      activeWorkspaceId,
    );
    const supportsWorkspaceMultiplicity = selectHostFeature(
      sessionState,
      activeWorkspaceServerId,
      "workspaceMultiplicity",
    );
    const canUseActiveWorkspaceContext = Boolean(
      activeWorkspace &&
      (supportsWorkspaceMultiplicity ||
        canCreateWorktreeForProjectKind(activeWorkspace.projectKind)),
    );

    router.push(
      buildNewWorkspaceRoute(
        activeWorkspace && canUseActiveWorkspaceContext
          ? {
              serverId: activeWorkspaceServerId,
              sourceDirectory: activeWorkspace.projectRootPath,
              projectId: activeWorkspace.projectId,
            }
          : { serverId: activeWorkspaceServerId },
      ),
    );
  }, [activeWorkspaceId, activeWorkspaceServerId, onBeforeNavigate]);
}
