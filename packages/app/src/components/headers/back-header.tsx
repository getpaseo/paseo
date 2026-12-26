import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { router } from "expo-router";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import { ScreenHeader } from "./screen-header";
import { ScreenTitle } from "./screen-title";
import { CompactHeader, WideHeaderBarGroups } from "./compact-header";
import { HeaderToggleButton } from "./header-toggle-button";
import {
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
} from "@/components/ui/icon-button-chrome";
import { ToolbarPill, useToolbarStyle } from "@/components/ui/toolbar-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import type { VerticalBarGroupSpec } from "@/window-layout";

const ThemedArrowLeft = withUnistyles(ArrowLeft);
const NO_SHORTCUT: ShortcutKey[] = [];

interface BackHeaderProps {
  title?: string;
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
  rightContent,
  barGroups,
  verticalBarActive,
  onBack,
}: BackHeaderProps) {
  const isCompact = useIsCompactFormFactor();
  if (isCompact) {
    return (
      <CompactHeader
        navigation="back"
        title={title}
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
  const glyphSize = useIconButtonChromeGlyphSize("large");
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
        <ThemedArrowLeft size={glyphSize} uniProps={mutedIconColorMapping} />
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
              <ThemedArrowLeft size={ICON_SIZE.lg} uniProps={mutedIconColorMapping} />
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
  left: {
    gap: theme.spacing[2],
  },
  backButton: {
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
}));
