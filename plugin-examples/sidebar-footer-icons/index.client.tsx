import { useCallback, useMemo } from "react";
import type {
  PluginClientContext,
  PluginPopoverProps,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarFooterIcon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";

const REVIEW_BADGE = {
  text: "3",
  tone: "warning",
  accessibilityLabel: "3 pending reviews",
} as const;

function ReviewQueueScreen({ theme }: PluginScreenProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  return (
    <View style={styles.screen}>
      <Text style={styles.foreground}>3 reviews waiting</Text>
    </View>
  );
}

function QuickToolsPopover({ theme, close, openScreen }: PluginPopoverProps) {
  const styles = useMemo(() => createStyles(theme), [theme]);
  const openReviews = useCallback(() => {
    close();
    openScreen({ screenId: "reviews" });
  }, [close, openScreen]);
  return (
    <View style={styles.popover}>
      <Text style={styles.popoverTitle}>Quick tools</Text>
      <Pressable accessibilityRole="button" onPress={openReviews}>
        <Text style={styles.action}>Open review queue</Text>
      </Pressable>
    </View>
  );
}

function ReviewQueueIcon({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const openReviews = useCallback(() => openScreen({ screenId: "reviews" }), [openScreen]);
  return (
    <SidebarFooterIcon
      icon="Inbox"
      label="Review queue (3)"
      active={currentScreen?.screenId === "reviews"}
      badge={REVIEW_BADGE}
      onPress={openReviews}
    />
  );
}

function QuickToolsIcon({ openPopover }: PluginSidebarItemProps) {
  const open = useCallback(() => openPopover(QuickToolsPopover), [openPopover]);
  return <SidebarFooterIcon icon="SlidersHorizontal" onPress={open} />;
}

function FallbackHeaderRow({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const openReviews = useCallback(() => openScreen({ screenId: "reviews" }), [openScreen]);
  return (
    <SidebarRow
      icon="Inbox"
      label="Review queue (3)"
      active={currentScreen?.screenId === "reviews"}
      onPress={openReviews}
    />
  );
}

function createStyles(theme: PluginScreenProps["theme"]) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      padding: 24,
      backgroundColor: theme.colors.surface0,
    },
    foreground: {
      color: theme.colors.foreground,
    },
    popover: {
      padding: 12,
      gap: 8,
    },
    popoverTitle: {
      color: theme.colors.foreground,
      fontWeight: "600",
    },
    action: {
      color: theme.colors.accent ?? theme.colors.foreground,
    },
  });
}

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "reviews",
    title: "Review queue",
    Component: ReviewQueueScreen,
  });

  if (!client.addSidebarFooterIcon) {
    const stopFallback = client.addSidebarHeaderItem({
      id: "reviews",
      title: "Review queue",
      Component: FallbackHeaderRow,
    });
    return () => {
      stopFallback();
      stopScreen();
    };
  }

  const stopReviews = client.addSidebarFooterIcon({
    id: "reviews",
    title: "Review queue",
    Component: ReviewQueueIcon,
  });
  const stopTools = client.addSidebarFooterIcon({
    id: "quick-tools",
    title: "Quick tools",
    Component: QuickToolsIcon,
  });

  return () => {
    stopTools();
    stopReviews();
    stopScreen();
  };
}
