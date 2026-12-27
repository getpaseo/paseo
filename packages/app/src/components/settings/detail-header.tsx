import ArrowLeft from "lucide-react-native/icons/arrow-left";
import X from "lucide-react-native/icons/x";
import { useMemo, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PageTitle, type PageTitleParent } from "@/components/page-layout";
import { Button } from "@/components/ui/button";
import { TITLE_GAP } from "@/components/ui/control-geometry";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isIOS } from "@/constants/platform";
import { ICON_SIZE } from "@/styles/theme";
import { SettingsIconButton, SettingsIconButtons } from "./icon-button";
import { useIsBesideSettingsList } from "./list-and-item";

/**
 * "Back to …" above a settings detail page on wide layouts, where the page has no header of its
 * own. The ghost button drops its padding so the arrow sits on the content's leading rail.
 */
export function SettingsBackLink({
  label,
  onPress,
  testID,
}: {
  label: string;
  onPress: () => void;
  testID?: string;
}) {
  return (
    <Button
      testID={testID}
      accessibilityLabel={label}
      onPress={onPress}
      variant="ghost"
      leftIcon={ArrowLeft}
      style={styles.backLink}
    >
      {label}
    </Button>
  );
}

/**
 * The top of a settings detail page: the icon and name of the thing the page is about, with an
 * optional control after the name, icon buttons at the trailing edge and a status line below. On wide
 * layouts it is the page's title and names the parent page first, which goes back to it; beside the
 * parent's list it drops the name and closes from the trailing edge instead. On compact layouts the
 * back header already names the parent.
 */
export function SettingsDetailHeader({
  parent,
  icon,
  title,
  trailing,
  actions,
  status,
  titleTestID,
}: {
  parent: PageTitleParent;
  icon?: ReactNode;
  /** Absent while the page has nothing to name, such as a project that no longer exists. */
  title?: string;
  trailing?: ReactNode;
  /** `SettingsIconButton`s and a `SettingsRowMenu` placed on the heading. */
  actions?: ReactNode;
  status?: ReactNode;
  titleTestID?: string;
}) {
  const isCompact = useIsCompactFormFactor();
  const isBesideList = useIsBesideSettingsList();
  // The wrapper stays at every width: an action's open sheet is state inside it, which a remount
  // would drop.
  const wideActions = useMemo(
    () =>
      actions || isBesideList ? (
        <SettingsIconButtons>
          {actions}
          {isBesideList ? (
            <SettingsIconButton
              icon={X}
              label={parent.accessibilityLabel}
              onPress={parent.onPress}
              testID={parent.testID}
            />
          ) : null}
        </SettingsIconButtons>
      ) : undefined,
    [actions, isBesideList, parent],
  );
  if (!isCompact)
    return (
      <PageTitle
        parent={isBesideList ? undefined : parent}
        icon={icon}
        title={title}
        adornment={trailing}
        actions={wideActions}
        status={status}
        titleTestID={titleTestID}
      />
    );
  if (title === undefined) return null;
  return (
    <View style={styles.header}>
      <View style={styles.titleRow}>
        {icon ? <View testID="title-icon">{icon}</View> : null}
        <View style={styles.name}>
          <Text
            accessibilityRole={isIOS ? "header" : undefined}
            style={styles.title}
            numberOfLines={isIOS ? 2 : 1}
            testID={titleTestID}
          >
            {title}
          </Text>
          {trailing}
        </View>
        {actions ? (
          <View style={styles.actions}>
            <SettingsIconButtons>{actions}</SettingsIconButtons>
          </View>
        ) : null}
      </View>
      {status ? <View style={icon ? styles.statusAfterIcon : undefined}>{status}</View> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  backLink: {
    alignSelf: "flex-start",
    paddingHorizontal: 0,
  },
  header: {
    // Line up with the section titles, which sit inset from their cards.
    marginLeft: isIOS ? 0 : theme.spacing[1],
    gap: isIOS ? theme.spacing[2] : theme.spacing[1.5],
    marginBottom: theme.spacing[6],
  },
  // The icon is as large as the name's row draws it, so the status starts where the name does.
  statusAfterIcon: {
    marginLeft: ICON_SIZE.md + theme.spacing[3],
  },
  titleRow: {
    minHeight: theme.spacing[7],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  // The control after the name is the name's, so it sits as close as on a wide page.
  name: {
    flexDirection: "row",
    alignItems: "center",
    gap: TITLE_GAP,
    flexShrink: 1,
    minWidth: 0,
  },
  actions: {
    marginLeft: "auto",
  },
  title: {
    color: theme.colors.foreground,
    fontSize: isIOS ? theme.fontSize["2xl"] : theme.fontSize.base,
    fontWeight: isIOS ? theme.fontWeight.semibold : theme.fontWeight.medium,
    flexShrink: 1,
  },
}));
