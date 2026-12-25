import * as Clipboard from "expo-clipboard";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Copy from "lucide-react-native/icons/copy";
import type { TFunction } from "i18next";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { RowHintLine, type SettingsRowHintStatus } from "@/components/settings";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { useToast } from "@/contexts/toast-context";
import { ICON_SIZE } from "@/styles/theme";
import { useCheckedLabel, type ProviderRefresh } from "./provider-refresh";
import type { ProviderStatus } from "./provider-status";

const ThemedChevron = withUnistyles(ChevronRight);
const ERROR_SHEET_SNAP_POINTS = ["50%", "85%"];

/** The host's words about a failure, as they were when the line was pressed. */
interface Fault {
  title: string;
  message: string;
}

/**
 * How a provider is doing, on one line of fixed height under its name, so a change of status moves
 * nothing. Only a failure takes the error tone, and its line opens the host's whole message. A
 * required secret nobody has set yet is a field to fill in, not a failure.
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
  const content = <RowHintLine hint={line} status={mark} hintStyle={styles.text} flush />;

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

function describeStatus(
  status: ProviderStatus,
  label: string,
  t: TFunction,
): { text: string; mark: SettingsRowHintStatus | undefined } {
  switch (status.kind) {
    case "removing":
      return { text: t("settings.providers.actions.removing"), mark: "busy" };
    case "checking":
      return { text: t("settings.providers.installation.checking"), mark: "busy" };
    case "available":
      return { text: t("settings.providers.statuses.available"), mark: undefined };
    case "notInstalled":
      return { text: t("settings.providers.statuses.notInstalled"), mark: undefined };
    case "disabled":
      return { text: t("settings.providers.statuses.disabled"), mark: undefined };
    case "secretRequired":
      return {
        text: t("settings.providers.instance.needsField", { field: status.field }),
        mark: undefined,
      };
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
    flexShrink: 1,
    minWidth: 0,
    justifyContent: "center",
  },
  pressable: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 1,
    minWidth: 0,
    borderRadius: theme.borderRadius.sm,
  },
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.45),
  },
}));
