import * as Clipboard from "expo-clipboard";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { STATUS_DOT_SIZE, StatusDot, type StatusDotTone } from "@/components/ui/status-dot";
import { useToast } from "@/contexts/toast-context";
import { ICON_SIZE } from "@/styles/theme";
import { describeBlocker } from "./blocker";
import { useCheckedLabel, type ProviderRefresh } from "./provider-refresh";
import type { ProviderStatus } from "./provider-status";

const ThemedChevron = withUnistyles(ChevronRight);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const ERROR_SHEET_SNAP_POINTS = ["50%", "85%"];

/** The host's words about a failure, as they were when the line was pressed. */
interface Fault {
  title: string;
  message: string;
}

/**
 * How a provider is doing, on one line of fixed height under its name, so a change of status moves
 * nothing. The dot before the words carries the tone, and a failure's line opens the host's whole
 * message.
 */
export function ProviderStatusLine({
  label,
  status,
  refresh,
}: {
  label: string;
  status: ProviderStatus;
  /** Says when the provider last answered. Null when the model list says it. */
  refresh: ProviderRefresh | null;
}) {
  const { t } = useTranslation();
  const checked = useCheckedLabel(refresh?.checkedAt);
  const [fault, setFault] = useState<Fault | null>(null);
  const [faultOpen, setFaultOpen] = useState(false);
  const closeFault = useCallback(() => setFaultOpen(false), []);
  const { text, mark } = describeStatus(status, label, t);
  const settled = status.kind !== "checking" && status.kind !== "removing";
  const line = settled && checked ? `${text} · ${checked}` : text;
  // Only a failure has more to read than the line says.
  const message =
    status.kind === "unavailable"
      ? (status.error ?? t("settings.providers.diagnostic.unknownError"))
      : null;
  const openFault = useCallback(() => {
    if (message === null) return;
    setFault({ title: text, message });
    setFaultOpen(true);
  }, [message, text]);
  const content = (
    <>
      <StatusMark mark={mark} />
      <Text style={styles.text} numberOfLines={1}>
        {line}
      </Text>
    </>
  );

  return (
    // The pencil's hit area above reaches into the empty part of this line.
    <View style={styles.line} pointerEvents="box-none">
      {message === null ? (
        <View style={styles.content} testID="provider-status">
          {content}
        </View>
      ) : (
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={line}
          onPress={openFault}
          style={styles.pressable}
          testID="provider-status"
        >
          {content}
          <ThemedChevron size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
        </PressHighlight>
      )}
      <FaultSheet fault={fault} visible={faultOpen} onClose={closeFault} />
    </View>
  );
}

type StatusMarkKind = StatusDotTone | "busy";

/** The dot, or a spinner centered where the dot goes, so the words never move. */
function StatusMark({ mark }: { mark: StatusMarkKind }) {
  if (mark !== "busy") return <StatusDot tone={mark} slotWidth={STATUS_DOT_SIZE} />;
  return (
    <View style={styles.busy}>
      <ThemedLoadingSpinner size={ICON_SIZE.xs} uniProps={mutedIconColorMapping} />
    </View>
  );
}

function describeStatus(
  status: ProviderStatus,
  label: string,
  t: TFunction,
): { text: string; mark: StatusMarkKind } {
  switch (status.kind) {
    case "removing":
      return { text: t("settings.providers.actions.removing"), mark: "busy" };
    case "checking":
      return { text: t("settings.providers.installation.checking"), mark: "busy" };
    case "available":
      return { text: t("settings.providers.statuses.available"), mark: "online" };
    case "notInstalled":
    case "disabled":
      return { text: describeBlocker(status, t).text, mark: "offline" };
    case "secretRequired":
      return { text: describeBlocker(status, t).text, mark: "warning" };
    case "unavailable":
      return {
        text: t("settings.providers.detail.unavailableTitle", { name: label }),
        mark: "error",
      };
  }
}

function FaultSheet({
  fault,
  visible,
  onClose,
}: {
  fault: Fault | null;
  visible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const message = fault?.message ?? "";
  const handleCopy = useCallback(() => {
    void Clipboard.setStringAsync(message)
      .then(() => toast.copied())
      .catch(() => toast.error(t("common.errors.unableToCopy")));
  }, [message, t, toast]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: fault?.title ?? "",
      actions: (
        <SheetHeaderIconButton icon={Copy} label={t("common.actions.copy")} onPress={handleCopy} />
      ),
    }),
    [fault?.title, handleCopy, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      snapPoints={ERROR_SHEET_SNAP_POINTS}
      desktopHeight="auto"
      scrollable={false}
      testID="provider-error-sheet"
    >
      <ScrollableCodeSurface maxHeight={480} horizontal={false} testID="provider-error">
        {message}
      </ScrollableCodeSurface>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Taller than neither the text nor the spinner, dot or chevron beside it.
  line: {
    height: Math.round(theme.fontSize.sm * 1.45),
    flexDirection: "row",
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 1,
    minWidth: 0,
  },
  busy: {
    width: STATUS_DOT_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  pressable: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    flexShrink: 1,
    minWidth: 0,
    borderRadius: theme.borderRadius.sm,
  },
  text: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
}));
