import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { ToastViewport, type ToastState } from "@/components/toast-host";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import type { Theme } from "@/styles/theme";

const spinnerColor = (theme: Theme) => ({ color: theme.colors.foreground });
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const keepUntilSettled = () => {};
// Negative IDs cannot collide with useToastHost's positive 1, 2, ... sequence.
const TOAST_IDS = { reconnecting: -1, updating: -2 } as const;

export type PanelProgress = keyof typeof TOAST_IDS;

type PanelProgressToastProps = (
  | { panel: "agent"; progress: PanelProgress | null }
  | { panel: "terminal"; progress: "reconnecting" | null }
) & {
  toast?: ToastState | null;
  onDismiss?: (id: number) => void;
};

/**
 * The pill over the top of a panel whose content waits on the host. It covers the content and
 * never moves it. A `toast` of the panel's own takes its place.
 */
export function PanelProgressToast({
  panel,
  progress,
  toast = null,
  onDismiss = keepUntilSettled,
}: PanelProgressToastProps) {
  const { t } = useTranslation();
  const label = progress ? t(`agentPanel.states.${progress}`) : null;
  const progressToast = useMemo<ToastState | null>(
    () =>
      progress && label
        ? {
            id: TOAST_IDS[progress],
            content: label,
            nativeMessage: label,
            icon: <ThemedLoadingSpinner size={18} uniProps={spinnerColor} />,
            variant: "default",
            durationMs: null,
            testID: `${panel}-${progress}-toast`,
          }
        : null,
    [panel, progress, label],
  );
  return (
    <ToastViewport
      toast={toast ?? progressToast}
      onDismiss={toast ? onDismiss : keepUntilSettled}
      placement="panel"
    />
  );
}
