import { createContext, useContext, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout, type PageHost } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import {
  SETTINGS_ITEM_COLUMN_MIN_WIDTH,
  SETTINGS_LIST_COLUMN_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useSettingsScrollPosition } from "@/navigation/settings-presentation";
import { useCenterRegionLayout } from "@/shell-layout";
import { usePanelStore } from "@/stores/panel-store";
import { settingsSidebarWidth } from "./sidebar-width";
import { WindowChromeRegion } from "@/utils/desktop-window";
import { SettingsIconButton, SettingsIconButtons, type SettingsIcon } from "./icon-button";
import { SelectedRowContext } from "./item-row";

const BesideListContext = createContext(false);
const ListColumnContext = createContext(false);

/** Whether the window has room for a Settings list and its open item side by side. */
export function useIsSettingsSplit(): boolean {
  const { width } = useCenterRegionLayout();
  const preferred = usePanelStore((s) => s.sidebarWidth);
  return (
    width - settingsSidebarWidth(preferred, width) >=
    SETTINGS_LIST_COLUMN_WIDTH + SETTINGS_ITEM_COLUMN_MIN_WIDTH
  );
}

/** True on an item's page while the list it came from shows beside it. */
export function useIsBesideSettingsList(): boolean {
  return useContext(BesideListContext);
}

/** True inside a Settings list while it occupies the narrow column beside an open item. */
export function useIsSettingsListColumn(): boolean {
  return useContext(ListColumnContext);
}

/** The list's main control, at the end of its title. Under the split width it is the icon alone. */
export interface SettingsListAction {
  label: string;
  icon: SettingsIcon;
  onPress: () => void;
  disabled?: boolean;
  testID: string;
}

export interface SettingsListAndItemProps {
  /** Names the list, so where it is scrolled to follows it from one screen to the next. */
  listKey: string;
  title: string;
  /** The host whose list this is. */
  host?: PageHost;
  description?: string;
  descriptionTestID?: string;
  /** Standalone width of the list column when no item is open. Defaults to `"default"`. */
  listWidth?: "default" | "wide";
  list: ReactNode;
  action?: SettingsListAction;
  /** The open item, or null while the list is alone. `page` draws its own heading. */
  item: { key: string; page: ReactNode } | null;
  /** Leaves this screen from the header of a compact window. */
  onBack: () => void;
}

/**
 * A Settings section made of a list and the pages of its items. With an item open, a wide window
 * shows the list and the item side by side and a narrower one shows the item alone. Beside an item
 * the list's title is a strip in the window's top band, level with the sidebar's top row.
 *
 * The item keeps its place in the tree at every width, so a resize keeps what is typed in it.
 *
 * A list first shown with an item already open, as after a reload, scrolls to the selected
 * `SettingsItemRow`.
 */
export function SettingsListAndItem({
  listKey,
  title,
  host,
  description,
  descriptionTestID,
  listWidth = "default",
  list,
  action,
  item,
  onBack,
}: SettingsListAndItemProps) {
  const isCompact = useIsCompactFormFactor();
  const isSplit = useIsSettingsSplit();
  const showsList = item === null || isSplit;
  // Once shown, the list stays mounted, so a sheet it opened keeps its input across a resize.
  const mountsList = useLatchedBoolean(showsList);
  const { scroll, contentRef, listRef, revealRow } = useSettingsScrollPosition(
    listKey,
    showsList,
    item?.key ?? null,
  );
  const listStyle = useMemo(
    () => [item ? styles.listColumn : styles.fill, !showsList && styles.hidden],
    [item, showsList],
  );
  const headerBack = isCompact ? onBack : undefined;
  const isBesideItem = item !== null && isSplit;
  // A labelled button would take the room of the title it sits beside.
  const iconOnly = isBesideItem || !isSplit;
  const titleActions = useMemo(
    () =>
      action ? (
        <ListActionButton action={action} iconOnly={iconOnly} inStrip={isBesideItem} />
      ) : undefined,
    [action, iconOnly, isBesideItem],
  );

  let listTestID: string | undefined;
  if (!isCompact) listTestID = item ? "settings-list-scroll-body" : "settings-detail-scroll-body";

  return (
    <View style={styles.row}>
      {mountsList ? (
        <View style={listStyle}>
          {/* Beside an item, the list reaches neither top corner of the window. */}
          <WindowChromeRegion corners={item ? "none" : "both"}>
            <ListColumnContext.Provider value={item !== null}>
              <SelectedRowContext.Provider value={revealRow}>
                <PageLayout
                  title={title}
                  host={host}
                  titlePlacement={isBesideItem ? "strip" : "page"}
                  description={description}
                  descriptionTestID={descriptionTestID}
                  onBack={headerBack}
                  actions={titleActions}
                  width={item ? "default" : listWidth}
                  scroll={scroll}
                  contentRef={contentRef}
                  bodyRef={listRef}
                  testID={listTestID}
                  titleTestID={isCompact ? undefined : "settings-detail-header-title"}
                >
                  {list}
                </PageLayout>
              </SelectedRowContext.Provider>
            </ListColumnContext.Provider>
          </WindowChromeRegion>
        </View>
      ) : null}
      {item ? (
        <View key={item.key} style={styles.fill}>
          <BesideListContext.Provider value={isSplit}>
            <PageLayout
              title={isCompact ? title : undefined}
              host={isCompact ? host : undefined}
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

function ListActionButton({
  action,
  iconOnly,
  inStrip,
}: {
  action: SettingsListAction;
  iconOnly: boolean;
  inStrip: boolean;
}) {
  if (iconOnly) {
    return (
      <SettingsIconButtons rail={inStrip ? "card" : "row"}>
        <SettingsIconButton {...action} />
      </SettingsIconButtons>
    );
  }
  return (
    <Button
      variant="secondary"
      leftIcon={action.icon}
      onPress={action.onPress}
      disabled={action.disabled}
      accessibilityLabel={action.label}
      testID={action.testID}
    >
      {action.label}
    </Button>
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
