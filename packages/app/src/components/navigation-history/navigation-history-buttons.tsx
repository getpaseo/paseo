import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import {
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import {
  navigateHistoryBack,
  navigateHistoryForward,
  useCanNavigateHistoryBack,
  useCanNavigateHistoryForward,
} from "@/stores/navigation-history-store";

const ThemedArrowLeft = withUnistyles(ArrowLeft);
const ThemedArrowRight = withUnistyles(ArrowRight);

interface NavigationHistoryButtonsProps {
  /** Header chrome on wide layouts; the compact tab-rail chrome in focus mode. */
  variant?: "header" | "toolbar";
}

/**
 * Back/forward through the window's visit history. The buttons live in chrome the app always
 * shows; disabled rather than hidden, so their position never shifts as history fills.
 */
export function NavigationHistoryButtons({ variant = "header" }: NavigationHistoryButtonsProps) {
  const { t } = useTranslation();
  const canGoBack = useCanNavigateHistoryBack();
  const canGoForward = useCanNavigateHistoryForward();
  const backKeys = useShortcutKeys("navigation-back");
  const forwardKeys = useShortcutKeys("navigation-forward");
  const backLabel = t("settings.shortcuts.help.goBack");
  const forwardLabel = t("settings.shortcuts.help.goForward");
  const glyphSize =
    variant === "toolbar" ? paneContentToolbarIconSize(false) : iconButtonChromeGlyphSize("large");
  const handleBack = useCallback(() => {
    navigateHistoryBack();
  }, []);
  const handleForward = useCallback(() => {
    navigateHistoryForward();
  }, []);

  const backIcon = (
    <ThemedArrowLeft size={glyphSize} strokeWidth={1.5} uniProps={mutedIconColorMapping} />
  );
  const forwardIcon = (
    <ThemedArrowRight size={glyphSize} strokeWidth={1.5} uniProps={mutedIconColorMapping} />
  );

  if (variant === "toolbar") {
    return (
      <>
        <ToolbarButton
          label={backLabel}
          shortcut={backKeys}
          testID="navigation-history-back"
          disabled={!canGoBack}
          onPress={handleBack}
        >
          {backIcon}
        </ToolbarButton>
        <ToolbarButton
          label={forwardLabel}
          shortcut={forwardKeys}
          testID="navigation-history-forward"
          disabled={!canGoForward}
          onPress={handleForward}
        >
          {forwardIcon}
        </ToolbarButton>
      </>
    );
  }

  return (
    <>
      <HeaderToggleButton
        onPress={handleBack}
        tooltipLabel={backLabel}
        tooltipKeys={backKeys?.[0] ?? []}
        tooltipSide="top"
        testID="navigation-history-back"
        disabled={!canGoBack}
        accessibilityRole="button"
        accessibilityLabel={backLabel}
      >
        {backIcon}
      </HeaderToggleButton>
      <HeaderToggleButton
        onPress={handleForward}
        tooltipLabel={forwardLabel}
        tooltipKeys={forwardKeys?.[0] ?? []}
        tooltipSide="top"
        testID="navigation-history-forward"
        disabled={!canGoForward}
        accessibilityRole="button"
        accessibilityLabel={forwardLabel}
      >
        {forwardIcon}
      </HeaderToggleButton>
    </>
  );
}
