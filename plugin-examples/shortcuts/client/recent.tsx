import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Shortcut, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { DecisionList } from "./decision-list";
import { RECENT_DECISIONS } from "./decisions";

function RecentDecisions({ theme, close, openScreen }: PluginPopoverProps) {
  const styles = useMemo(
    () => ({
      popover: { gap: 8, padding: 12, minWidth: 260 },
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      text: { color: theme.colors.foreground },
    }),
    [theme],
  );
  const openInbox = useCallback(() => {
    close();
    openScreen({ screenId: "inbox" });
  }, [close, openScreen]);
  return (
    <View style={styles.popover}>
      {/* The popover's list answers J while it is open; the Inbox list gets J back on close. */}
      <DecisionList title="Recent" decisions={RECENT_DECISIONS} active theme={theme} />
      <Pressable accessibilityRole="button" style={styles.row} onPress={openInbox}>
        <Text style={styles.text}>Open Inbox</Text>
        <Shortcut action="open" />
      </Pressable>
      <Pressable accessibilityRole="button" onPress={close}>
        <Text style={styles.text}>Close</Text>
      </Pressable>
    </View>
  );
}

export function RecentDecisionsItem({ currentScreen, openPopover }: PluginSidebarItemProps) {
  const open = useCallback(() => openPopover(RecentDecisions), [openPopover]);
  return <SidebarRow icon="Inbox" active={currentScreen?.screenId === "inbox"} onPress={open} />;
}
