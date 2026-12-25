import { createContext, useContext, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import {
  SETTINGS_LIST_AND_ITEM_MIN_WIDTH,
  SETTINGS_LIST_COLUMN_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useSettingsScrollPosition } from "@/navigation/settings-presentation";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { WindowChromeRegion } from "@/utils/desktop-window";

const BesideListContext = createContext(false);

/** Whether the window has room for a Settings list and its open item side by side. */
export function useIsSettingsSplit(): boolean {
  return useViewportSnapshot().width >= SETTINGS_LIST_AND_ITEM_MIN_WIDTH;
}

/** True on an item's page while the list it came from shows beside it. */
export function useIsBesideSettingsList(): boolean {
  return useContext(BesideListContext);
}

export interface SettingsListAndItemProps {
  /** Names the list, so where it is scrolled to follows it from one screen to the next. */
  listKey: string;
  title: string;
  list: ReactNode;
  /** Header controls for the list, which stay with it beside an open item. */
  listActions?: ReactNode;
  /** The open item, or null while the list is alone. `page` draws its own heading. */
  item: { key: string; page: ReactNode } | null;
  /** Leaves this screen from the header of a compact window. */
  onBack: () => void;
}

/**
 * A Settings section made of a list and the pages of its items. With an item open, a wide window
 * shows the list and the item side by side and a narrower one shows the item alone.
 *
 * The item keeps its place in the tree at every width, so a resize keeps what is typed in it.
 */
export function SettingsListAndItem({
  listKey,
  title,
  list,
  listActions,
  item,
  onBack,
}: SettingsListAndItemProps) {
  const isCompact = useIsCompactFormFactor();
  const isSplit = useIsSettingsSplit();
  const showsList = item === null || isSplit;
  // Once shown, the list stays mounted, so a sheet it opened keeps its input across a resize.
  const mountsList = useLatchedBoolean(showsList);
  const scroll = useSettingsScrollPosition(listKey, showsList);
  const listStyle = useMemo(
    () => [item ? styles.listColumn : styles.fill, !showsList && styles.hidden],
    [item, showsList],
  );
  const headerBack = isCompact ? onBack : undefined;

  let listTestID: string | undefined;
  if (!isCompact) listTestID = item ? "settings-list-scroll-body" : "settings-detail-scroll-body";

  return (
    <View style={styles.row}>
      {mountsList ? (
        <View style={listStyle}>
          {/* Beside an item, the list reaches neither top corner of the window. */}
          <WindowChromeRegion corners={item ? "none" : "both"}>
            <PageLayout
              title={title}
              onBack={headerBack}
              actions={listActions}
              scroll={scroll}
              testID={listTestID}
              titleTestID={isCompact ? undefined : "settings-detail-header-title"}
            >
              {list}
            </PageLayout>
          </WindowChromeRegion>
        </View>
      ) : null}
      {item ? (
        <View key={item.key} style={styles.fill}>
          <BesideListContext.Provider value={isSplit}>
            <PageLayout
              title={isCompact ? title : undefined}
              onBack={headerBack}
              testID={isCompact ? undefined : "settings-detail-scroll-body"}
            >
              {item.page}
            </PageLayout>
          </BesideListContext.Provider>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flex: 1,
    flexDirection: "row",
  },
  fill: {
    flex: 1,
    minWidth: 0,
  },
  listColumn: {
    width: SETTINGS_LIST_COLUMN_WIDTH,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
  },
  hidden: {
    display: "none",
  },
}));
