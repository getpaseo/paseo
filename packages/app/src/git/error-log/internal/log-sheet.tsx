import * as Clipboard from "expo-clipboard";
import Copy from "lucide-react-native/icons/copy";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  AdaptiveModalSheet,
  SheetHeaderIconButton,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { useToast } from "@/contexts/toast-context";
import { useGitErrorLogStore } from "./log-store";

const SNAP_POINTS = ["50%", "85%"];

/** The sheet the View Log button of a failed Git action opens. Mounted once, at the app root. */
export function GitErrorLogHost() {
  const { t } = useTranslation();
  const toast = useToast();
  const output = useGitErrorLogStore((state) => state.output);
  const visible = useGitErrorLogStore((state) => state.visible);
  const close = useGitErrorLogStore((state) => state.close);

  const copyOutput = useCallback(async () => {
    // Resolves false, without throwing, when the browser refuses the write.
    const copied = await Clipboard.setStringAsync(output).catch(() => false);
    if (copied) {
      toast.copied(t("workspace.git.actions.log.copied"));
    } else {
      toast.error(t("workspace.git.actions.log.copyFailed"));
    }
  }, [output, t, toast]);
  const copy = useCallback(() => void copyOutput(), [copyOutput]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("workspace.git.actions.log.title"),
      actions: (
        <SheetHeaderIconButton
          icon={Copy}
          label={t("workspace.git.actions.log.copy")}
          onPress={copy}
        />
      ),
    }),
    [copy, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={close}
      snapPoints={SNAP_POINTS}
      desktopHeight="auto"
      scrollable={false}
      testID="git-error-log-sheet"
    >
      <ScrollableCodeSurface maxHeight={480}>{output}</ScrollableCodeSurface>
    </AdaptiveModalSheet>
  );
}
