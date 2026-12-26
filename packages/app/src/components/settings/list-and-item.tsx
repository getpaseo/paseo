import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { PageLayout } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  SETTINGS_LIST_AND_ITEM_MIN_WIDTH,
  SETTINGS_LIST_COLUMN_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useSettingsScrollPosition } from "@/navigation/settings-presentation";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { WindowChromeRegion } from "@/utils/desktop-window";
import { SelectedRowContext } from "./item-row";

const BesideListContext = createContext(false);
const ListColumnContext = createContext(false);

/** Whether the window has room for a Settings list and its open item side by side. */
export function useIsSettingsSplit(): boolean {
  return useViewportSnapshot().width >= SETTINGS_LIST_AND_ITEM_MIN_WIDTH;
}

/** True on an item's page while the list it came from shows beside it. */
export function useIsBesideSettingsList(): boolean {
  return useContext(BesideListContext);
}

/** True inside a Settings list while it occupies the narrow 320px column beside an open item. */
export function useIsSettingsListColumn(): boolean {
  return useContext(ListColumnContext);
}

/** The list's main control, at the end of its title. Beside an item it is the icon alone. */
export interface SettingsListAction {
  label: string;
  icon: ReactElement;
  onPress: () => void;
  disabled?: boolean;
  testID: string;
}

export interface SettingsListAndItemProps {
  /** Names the list, so where it is scrolled to follows it from one screen to the next. */
  listKey: string;
  title: string;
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
 * shows the list and the item side by side and a narrower one shows the item alone.
 *
 * The item keeps its place in the tree at every width, so a resize keeps what is typed in it.
 *
 * A list first shown with an item already open, as after a reload, scrolls to the selected
 * `SettingsItemRow`.
 */
export function SettingsListAndItem({
  listKey,
  title,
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
  const { scroll, revealRow } = useSettingsScrollPosition(listKey, showsList, item?.key ?? null);
  const listStyle = useMemo(
    () => [item ? styles.listColumn : styles.fill, !showsList && styles.hidden],
    [item, showsList],
  );
  const headerBack = isCompact ? onBack : undefined;
  const isBesideItem = item !== null && isSplit;
  const titleActions = useMemo(
    () => (action ? <ListActionButton action={action} iconOnly={isBesideItem} /> : undefined),
    [action, isBesideItem],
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
                  description={description}
                  descriptionTestID={descriptionTestID}
                  descriptionLines={isBesideItem ? 1 : undefined}
                  onBack={headerBack}
                  actions={titleActions}
                  width={item ? "default" : listWidth}
                  scroll={scroll}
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

function ListActionButton({ action, iconOnly }: { action: SettingsListAction; iconOnly: boolean }) {
  const button = (
    <Button
      variant="secondary"
      leftIcon={action.icon}
      onPress={action.onPress}
      disabled={action.disabled}
      accessibilityLabel={action.label}
      testID={action.testID}
    >
      {iconOnly ? null : action.label}
    </Button>
  );
  if (!iconOnly) return button;
  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom">
        <Text style={styles.tooltip}>{action.label}</Text>
      </TooltipContent>
    </Tooltip>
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
  tooltip: {
    color: theme.colors.popoverForeground,
    fontSize: theme.fontSize.base,
  },
}));
