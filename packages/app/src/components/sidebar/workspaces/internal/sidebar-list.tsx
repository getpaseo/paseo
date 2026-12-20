import { useCallback, useEffect, useMemo, type MutableRefObject, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import type { GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListScroll,
  useSidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSidebarWorkspacePinController } from "@/hooks/use-sidebar-workspace-pin";
import { registerSidebarVisibleWorkspaceKeysReader } from "@/sidebar-selection";
import { persistRowReorder, persistSectionReorder, toggleSidebarFold } from "./actions";
import { useSidebarModelStores, useSidebarVisualSnapshot } from "./model-provider";
import { collectVisibleKeys } from "./projection";
import { SidebarSectionView, type SidebarSectionCallbacks } from "./sidebar-section";
import { SidebarWorkspaceSwitchProvider } from "./sidebar-workspace-switch-context";
import type { Fold, RowOrder, SectionOrder } from "./types";

export interface SidebarWorkspaceListProps {
  /** Called before navigating to a new-workspace creation route (never for workspace switching). */
  onBeforeCreateNavigate?: () => void;
  onAddProject?: () => void;
  onImportSession?: () => void;
  /** Gesture ref for coordinating with parent gestures (e.g., sidebar close). */
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
  /** Scrolls ahead of the first section. */
  leading?: ReactNode;
}

/**
 * The single generic sidebar workspace list. Renders `SidebarSection[]` from the unified
 * projection strictly from section data and declared capabilities.
 */
export function SidebarWorkspaceList({
  onBeforeCreateNavigate,
  onAddProject,
  onImportSession,
  parentGestureRef,
  dragGestureHostActive,
  leading,
}: SidebarWorkspaceListProps) {
  const stores = useSidebarModelStores();
  const { projection, scrollResetVersion } = useSidebarVisualSnapshot();
  const { toasts: toastsEnd } = useSidebarListBottomInsets();
  const toastAreaStyle = useMemo(() => [styles.toastArea, { bottom: toastsEnd }], [toastsEnd]);
  const onToggleWorkspacePin = useSidebarWorkspacePinController();

  // Supply committed visible keys directly from the external snapshot stores (zero render-time refs).
  useEffect(() => {
    return registerSidebarVisibleWorkspaceKeysReader(() =>
      collectVisibleKeys(
        stores.visualStore.getSnapshot().projection.sections,
        stores.selectionStore.getEffectiveKey(),
      ),
    );
  }, [stores]);

  const onToggleFold = useCallback((fold: Fold) => {
    toggleSidebarFold(fold);
  }, []);

  const onToggleMore = useCallback(
    (expandKey: string) => {
      stores.toggleExpanded(expandKey);
    },
    [stores],
  );

  const onReorderRows = useCallback((order: RowOrder, reorderedVisibleKeys: string[]) => {
    persistRowReorder(order, reorderedVisibleKeys);
  }, []);

  const onReorderSections = useCallback((order: SectionOrder, reorderedVisibleKeys: string[]) => {
    persistSectionReorder(order, reorderedVisibleKeys);
  }, []);

  const callbacks = useMemo<SidebarSectionCallbacks>(
    () => ({
      onToggleFold,
      onToggleMore,
      onReorderRows,
      onReorderSections,
      onToggleWorkspacePin,
      onBeforeCreateNavigate,
      onAddProject,
      onImportSession,
      parentGestureRef,
      dragGestureHostActive,
    }),
    [
      dragGestureHostActive,
      onAddProject,
      onBeforeCreateNavigate,
      onImportSession,
      onReorderRows,
      onReorderSections,
      onToggleFold,
      onToggleMore,
      onToggleWorkspacePin,
      parentGestureRef,
    ],
  );

  // Docked on wide layouts so it stays in view; on a phone the top of the list sits under the
  // floating controls, so Activity scrolls with the projects.
  const docked = !useIsCompactFormFactor();
  const activity = projection.activity ? (
    <View style={styles.activity}>
      <SidebarSectionView section={projection.activity} callbacks={callbacks} />
      <View style={styles.activityRule}>
        <SidebarSectionRule testID="sidebar-activity-rule" />
      </View>
    </View>
  ) : null;

  return (
    <SidebarWorkspaceSwitchProvider>
      <View style={styles.container}>
        {docked && activity ? (
          <ScrollView style={styles.activityDock} testID="sidebar-activity-dock">
            {activity}
          </ScrollView>
        ) : null}
        <View style={styles.listArea}>
          <SidebarListScroll
            leading={
              docked ? (
                leading
              ) : (
                <>
                  {leading}
                  {activity}
                </>
              )
            }
            testID={projection.scrollTestID}
            scrollResetKey={scrollResetVersion}
          >
            {projection.sections.map((section) => (
              <SidebarSectionView key={section.key} section={section} callbacks={callbacks} />
            ))}
          </SidebarListScroll>
        </View>
        <View style={toastAreaStyle} pointerEvents="box-none">
          <SidebarToastStage />
        </View>
      </View>
    </SidebarWorkspaceSwitchProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
  },
  listArea: {
    flex: 1,
    minHeight: 0,
  },
  // Never taller than this share of the sidebar; the projects keep the rest.
  activityDock: {
    flexGrow: 0,
    flexShrink: 0,
    maxHeight: "40%",
  },
  // The list's own row inset, so Activity lines up with the project rows.
  activity: {
    paddingHorizontal: theme.spacing[2],
  },
  // Edge to edge like the other section rules, out through the row inset.
  activityRule: {
    marginHorizontal: -theme.spacing[2],
  },
  toastArea: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
  },
}));
