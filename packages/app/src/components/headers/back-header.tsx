import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { router } from "expo-router";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import { ScreenHeader } from "./screen-header";
import { ScreenTitle } from "./screen-title";
import { CompactHeader, WideHeaderBarGroups } from "./compact-header";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { VerticalBarGroupSpec } from "@/window-layout";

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

function DesktopBackHeader({ title, rightContent, barGroups, onBack }: BackHeaderProps) {
  const { theme } = useUnistyles();
  const { t } = useTranslation();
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
          <Pressable
            onPress={handleBack}
            style={styles.backButton}
            accessibilityRole="button"
            accessibilityLabel={t("common.actions.back")}
          >
            <ArrowLeft size={theme.iconSize.lg} color={theme.colors.foregroundMuted} />
          </Pressable>
          {title && <ScreenTitle>{title}</ScreenTitle>}
        </>
      }
      right={wideRight}
      leftStyle={styles.left}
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
