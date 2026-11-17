import { useCallback, useEffect, useRef, useState } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import Check from "lucide-react-native/icons/check";
import Copy from "lucide-react-native/icons/copy";
import { withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { paneContentToolbarIconSize, ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";

const ThemedCopy = withUnistyles(Copy, mutedIconColorMapping);
const ThemedCheck = withUnistyles(Check, mutedIconColorMapping);

const COPIED_RESET_MS = 1500;

export interface CopyFeedback {
  copied: boolean;
  copy: () => Promise<void>;
}

/**
 * Runs a clipboard write with a brief check-mark confirmation and an error toast on failure.
 * Ignores presses while a previous write is still pending.
 */
export function useCopyFeedback(onCopy: () => Promise<boolean>): CopyFeedback {
  const { t } = useTranslation();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const writing = useRef(false);
  const resetRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetRef.current) clearTimeout(resetRef.current);
    },
    [],
  );

  const copy = useCallback(async () => {
    // A slow clipboard must not queue a second write behind the first.
    if (writing.current) return;
    writing.current = true;
    const written = await onCopy()
      .catch(() => false)
      .finally(() => {
        writing.current = false;
      });
    if (!written) {
      toast.error(t("common.errors.unableToCopy"));
      return;
    }
    setCopied(true);
    if (resetRef.current) clearTimeout(resetRef.current);
    resetRef.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
  }, [onCopy, t, toast]);

  return { copied, copy };
}

interface CopyIconButtonProps {
  /** Writes to the clipboard. Resolves false, or rejects, when nothing was written. */
  onCopy: () => Promise<boolean>;
  label: string;
  onFocus?: () => void;
  onBlur?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** A copy glyph that confirms in place with a check, and reports a failed write in a toast. */
export function CopyIconButton({
  onCopy,
  label,
  onFocus,
  onBlur,
  style,
  testID,
}: CopyIconButtonProps) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { copied, copy } = useCopyFeedback(onCopy);

  const Glyph = copied ? ThemedCheck : ThemedCopy;
  return (
    <ToolbarButton
      compact={compact}
      label={copied ? t("message.actions.copied") : label}
      onPress={copy}
      onFocus={onFocus}
      onBlur={onBlur}
      style={style}
      testID={testID}
    >
      <Glyph size={paneContentToolbarIconSize(compact)} />
    </ToolbarButton>
  );
}
