import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { router } from "expo-router";
import { StyleSheet } from "react-native-unistyles";
import { ScreenHeader } from "./screen-header";
import { ScreenTitle } from "./screen-title";
import { CompactHeader, WideHeaderBarGroups } from "./compact-header";
import { HeaderToggleButton } from "./header-toggle-button";
import { Icon } from "@/components/ui/icon";
import { ToolbarPill, useToolbarStyle } from "@/components/ui/toolbar-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { ShortcutKey } from "@/utils/format-shortcut";
import type { VerticalBarGroupSpec } from "@/window-layout";

const NO_SHORTCUT: ShortcutKey[] = [];

interface BackHeaderProps {
  title?: string;
  /** Drawn before the title on compact, such as the icon of what the screen is about. */
  titleIcon?: ReactNode;
  /** A line under the title on compact, such as the host a page belongs to. */
  subtitle?: string;
  /** Drawn before the subtitle. */
  subtitleIcon?: ReactNode;
  rightContent?: ReactNode;
  barGroups?: readonly VerticalBarGroupSpec<ReactNode>[];
  verticalBarActive?: boolean;
  onBack?: () => void;
}

function goBack(): void {
  router.back();
}

export function BackHeader({
  title,
  titleIcon,
  subtitle,
  subtitleIcon,
  rightContent,
  barGroups,
  verticalBarActive,
  onBack,
}: BackHeaderProps) {
  const isCompact = useIsCompactFormFactor();
  const subtitleLine = useMemo(
    () =>
      subtitle ? (
        <View style={styles.subtitleLine}>
          {subtitleIcon ? <View testID="header-subtitle-icon">{subtitleIcon}</View> : null}
          <Text style={styles.subtitle} numberOfLines={1}>
            {subtitle}
          </Text>
        </View>
      ) : undefined,
    [subtitle, subtitleIcon],
  );
  if (isCompact) {
    return (
      <CompactHeader
        navigation="back"
        testID="back-header"
        title={title}
        titleIcon={titleIcon}
        subtitle={subtitleLine}
        onBack={onBack}
        actions={rightContent}
        barGroups={barGroups}
        verticalBarActive={verticalBarActive}
      />
    );
  }
  return (
    <DesktopBackHeader
      title={title}
      rightContent={rightContent}
      barGroups={barGroups}
      onBack={onBack}
    />
  );
}

function WideTouchBackButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <ToolbarPill floating={false} testID="header-back-pill">
      <HeaderToggleButton
        onPress={onPress}
        tooltipLabel={t("common.actions.back")}
        tooltipKeys={NO_SHORTCUT}
        tooltipSide="right"
        testID="header-back-button"
        accessibilityRole="button"
        accessibilityLabel={t("common.actions.back")}
      >
        <Icon name="back" />
      </HeaderToggleButton>
    </ToolbarPill>
  );
}

function DesktopBackHeader({ title, rightContent, barGroups, onBack }: BackHeaderProps) {
  const { t } = useTranslation();
  const toolbarStyle = useToolbarStyle();
  const handleBack = useCallback(() => {
    if (onBack) {
      onBack();
      return;
    }
    goBack();
  }, [onBack]);

  const wideRight = useMemo(
    () =>
      rightContent || barGroups?.length ? (
        <WideHeaderBarGroups rightContent={rightContent} barGroups={barGroups} />
      ) : undefined,
    [barGroups, rightContent],
  );

  return (
    <ScreenHeader
      left={
        <>
          {toolbarStyle === "pill" ? (
            <WideTouchBackButton onPress={handleBack} />
          ) : (
            <Pressable
              onPress={handleBack}
              style={styles.backButton}
              accessibilityRole="button"
              accessibilityLabel={t("common.actions.back")}
            >
              <Icon name="back" size="lg" />
            </Pressable>
          )}
          {title && <ScreenTitle>{title}</ScreenTitle>}
        </>
      }
      right={wideRight}
      leftStyle={toolbarStyle === "pill" ? undefined : styles.left}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  subtitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  subtitle: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  left: {
    gap: theme.spacing[2],
  },
  backButton: {
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
}));
