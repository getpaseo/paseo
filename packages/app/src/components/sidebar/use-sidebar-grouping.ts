import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/contexts/toast-context";
import { useInstalledPlugins } from "@/plugins/registry";
import {
  findActiveSidebarView,
  sidebarViews,
  useSidebarViewSelection,
  type SidebarViewEntry,
} from "@/plugins/sidebar-view";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";

export interface SidebarGroupingState {
  groupMode: SidebarGroupMode;
  pluginSidebarViews: readonly SidebarViewEntry[];
  activeSidebarView: SidebarViewEntry | null;
  pending: boolean;
  setGrouping: (mode: SidebarGroupMode) => void;
  selectSidebarView: (viewId: string) => void;
}

/**
 * Shared ownership of built-in Project/Status grouping and plugin sidebar views.
 *
 * Switching to a built-in grouping resets any active or stale plugin view selection back to
 * `"default"`, committing `groupMode` only once the storage write succeeds so a failed write
 * never leaves the stored grouping out of sync with the visible view.
 */
export function useSidebarGrouping(): SidebarGroupingState {
  const { t } = useTranslation();
  const toast = useToast();
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const setGroupMode = useSidebarViewStore((state) => state.setGroupMode);
  const installedPlugins = useInstalledPlugins();
  const { state, setSelectionAsync, pending } = useSidebarViewSelection();

  const pluginSidebarViews = useMemo(() => sidebarViews(installedPlugins), [installedPlugins]);
  const activeSidebarView = useMemo(
    () => findActiveSidebarView(pluginSidebarViews, state),
    [pluginSidebarViews, state],
  );
  const isDefaultSelection = state.status === "ready" && state.selection === "default";

  const showSaveError = useCallback(
    (err: unknown) => {
      toast.error(
        err instanceof Error && err.message ? err.message : t("common.errors.unableToSave"),
      );
    },
    [t, toast],
  );

  const setGrouping = useCallback(
    (mode: SidebarGroupMode) => {
      if (isDefaultSelection) {
        setGroupMode(mode);
        return;
      }
      // `mutateAsync` settles even if switching views unmounts the header menu mid-write.
      void setSelectionAsync("default").then(() => setGroupMode(mode), showSaveError);
    },
    [isDefaultSelection, setGroupMode, setSelectionAsync, showSaveError],
  );

  const selectSidebarView = useCallback(
    (viewId: string) => {
      void setSelectionAsync(viewId).catch(showSaveError);
    },
    [setSelectionAsync, showSaveError],
  );

  return useMemo(
    () => ({
      groupMode,
      pluginSidebarViews,
      activeSidebarView,
      pending,
      setGrouping,
      selectSidebarView,
    }),
    [groupMode, pluginSidebarViews, activeSidebarView, pending, setGrouping, selectSidebarView],
  );
}
