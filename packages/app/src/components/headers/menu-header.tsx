import { useMemo, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "./screen-header";
import { ScreenTitle } from "./screen-title";
import { CompactHeader, WideHeaderBarGroups } from "./compact-header";
import { SidebarMenuToggle } from "./sidebar-menu-toggle";
import { useToolbarStyle } from "@/components/ui/toolbar-chrome";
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
  const toolbarStyle = useToolbarStyle();
  const wideRight = useMemo(
    () =>
      rightContent || barGroups?.length ? (
        <WideHeaderBarGroups rightContent={rightContent} barGroups={barGroups} />
      ) : undefined,
    [barGroups, rightContent],
  );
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
          <SidebarMenuToggle pill />
          {title && <ScreenTitle>{title}</ScreenTitle>}
        </>
      }
      right={wideRight}
      leftStyle={toolbarStyle === "pill" ? undefined : styles.left}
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
