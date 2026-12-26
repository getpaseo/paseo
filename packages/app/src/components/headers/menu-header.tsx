import type { ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "./screen-header";
import { ScreenTitle } from "./screen-title";
import { CompactHeader } from "./compact-header";
import { SidebarMenuToggle } from "./sidebar-menu-toggle";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { VerticalBarGroupSpec } from "@/window-layout";

interface MenuHeaderProps {
  title?: string;
  rightContent?: ReactNode;
  barGroups?: readonly VerticalBarGroupSpec<ReactNode>[];
  verticalBarActive?: boolean;
  borderless?: boolean;
  testID?: string;
}

export function MenuHeader({
  title,
  rightContent,
  barGroups,
  verticalBarActive,
  borderless,
  testID,
}: MenuHeaderProps) {
  const isCompact = useIsCompactFormFactor();
  if (isCompact) {
    return (
      <CompactHeader
        navigation="menu"
        title={title}
        actions={rightContent}
        barGroups={barGroups}
        verticalBarActive={verticalBarActive}
        testID={testID}
      />
    );
  }
  return (
    <ScreenHeader
      left={
        <>
          <SidebarMenuToggle />
          {title && <ScreenTitle>{title}</ScreenTitle>}
        </>
      }
      right={rightContent}
      leftStyle={styles.left}
      borderless={borderless}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  left: {
    gap: theme.spacing[2],
  },
}));
