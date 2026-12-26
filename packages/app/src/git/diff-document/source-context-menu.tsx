import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ViewStyle } from "react-native";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useToast } from "@/contexts/toast-context";
import { copyToClipboard } from "@/utils/copy-to-clipboard";

export function useCopySourceText(): (text: string) => void {
  const { t } = useTranslation();
  const toast = useToast();
  return useCallback(
    (text: string) => {
      void copyToClipboard(text)
        .then(() => toast.copied(t("common.states.copied")))
        .catch(() => toast.error(t("common.errors.unableToCopy")));
    },
    [t, toast],
  );
}

interface DiffSourceContextMenuProps {
  canCopy: boolean;
  canCopyLine: boolean;
  onCopy: () => void;
  onCopyLine: () => void;
  onSelectAll: () => void;
  onClose?: () => void;
  children: ReactNode;
}

/** The context menu over a diff's source, shared by the surfaces that have a mouse. */
export function DiffSourceContextMenu({
  canCopy,
  canCopyLine,
  onCopy,
  onCopyLine,
  onSelectAll,
  onClose,
  children,
}: DiffSourceContextMenuProps) {
  const { t } = useTranslation();
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) onClose?.();
    },
    [onClose],
  );
  return (
    <ContextMenu onOpenChange={handleOpenChange}>
      <ContextMenuTrigger contextOnly style={TRIGGER_STYLE}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent align="start" minWidth={180} testID="diff-source-context-menu">
        <ContextMenuItem disabled={!canCopy} onSelect={onCopy} testID="diff-source-copy-selection">
          {t("common.actions.copy")}
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!canCopyLine}
          onSelect={onCopyLine}
          testID="diff-source-copy-line"
        >
          {t("common.actions.copyLine")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onSelectAll} testID="diff-source-select-all">
          {t("common.actions.selectAll")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

const TRIGGER_STYLE: ViewStyle = { flex: 1, minHeight: 0 };
