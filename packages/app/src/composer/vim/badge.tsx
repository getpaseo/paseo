import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { ComposerVimController } from "./types";
import { useComposerVimStatus } from "./use-composer-vim";

const MODE_LABELS = {
  insert: "INSERT",
  replace: "REPLACE",
  normal: "NORMAL",
  visual: "VISUAL",
  "visual-line": "V-LINE",
} as const;

/** Pending keys shown to the left of the mode, keeping the last ones: the end of a command matters. */
const PENDING_WIDTH = 4;

/**
 * The vim mode of a composer, in its toolbar where the file editor shows its mode, in the same
 * style. The mode stays pinned beside the voice control; the keys of a half-typed command, such
 * as `3d`, grow to its left, as Vim's own command area does, so the mode never moves. Renders
 * nothing without vim, and nothing on a compact layout, where the cursor still shows the mode.
 * Only a mode change is announced: the pending keys change with every press.
 */
export function ComposerVimBadge({ vim }: { vim: ComposerVimController | null }) {
  const status = useComposerVimStatus(vim);
  const isCompact = useIsCompactFormFactor();
  const { t } = useTranslation();
  if (!status || isCompact) return null;
  // Keys, not characters: a named key such as `<C-w>` is one.
  const pending = (status.pending.match(/<[^>]*>|./g) ?? []).slice(-PENDING_WIDTH).join("");
  return (
    <View style={styles.badge} testID="composer-vim-mode">
      {/* The keys are a visual echo; the mode alone is announced. */}
      <Text style={[labelStyles.label, styles.pending]} numberOfLines={1} aria-hidden>
        {pending}
      </Text>
      <Text
        style={labelStyles.label}
        accessibilityLabel={t("panels.file.editor.vimMode", {
          mode: MODE_LABELS[status.mode],
        })}
        accessibilityLiveRegion="polite"
      >
        {MODE_LABELS[status.mode]}
      </Text>
    </View>
  );
}

/** The mode label, as the file editor's toolbar shows it. */
const labelStyles = StyleSheet.create((theme) => ({
  label: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
}));

const styles = StyleSheet.create((theme) => ({
  // A reserved width keeps the toolbar still while the label changes.
  badge: {
    minWidth: 112,
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    columnGap: theme.spacing[2],
  },
  // The keys end next to the mode and grow to its left, so the mode keeps its place.
  pending: {
    flexShrink: 1,
    textAlign: "right",
  },
}));
