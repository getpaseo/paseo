import * as Clipboard from "expo-clipboard";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { bySizing, ICON_BUTTON_SIZES, mapLayout } from "@/components/ui/control-geometry";
import { CopyIconButton } from "@/components/ui/copy-icon-button";
import { iconButtonChromeHang } from "@/components/ui/icon-button-chrome";
import { SurfaceCard } from "@/components/ui/scrollable-code-surface";
import { isWeb } from "@/constants/platform";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";

/**
 * Text to copy, with the copy button on the first line. Only that line makes room for the button,
 * so a long command keeps the full width below it.
 */
export function CommandBlock({
  text,
  copies = text,
  testID,
}: {
  text: string;
  copies?: string;
  testID: string;
}) {
  const { t } = useTranslation();
  const lines = useMemo(() => text.split("\n"), [text]);
  const copy = useCallback(() => Clipboard.setStringAsync(copies), [copies]);
  return (
    <SurfaceCard codeSurface style={styles.block} testID={testID}>
      {lines.map((line, index) => (
        <Text
          key={line}
          selectable
          style={[styles.line, index === 0 && styles.firstLine]}
          dataSet={CODE_SURFACE_DATASET}
        >
          {line}
        </Text>
      ))}
      <View style={styles.copy}>
        <CopyIconButton onCopy={copy} label={t("common.actions.copy")} testID={`${testID}-copy`} />
      </View>
    </SurfaceCard>
  );
}

const styles = StyleSheet.create((theme) => {
  const lineHeight = theme.fontSize.code * 1.5;
  return {
    block: {
      paddingVertical: theme.spacing[2],
      paddingHorizontal: theme.spacing[3],
    },
    line: {
      color: theme.colors.foreground,
      fontFamily: theme.fontFamily.mono,
      fontSize: theme.fontSize.code,
      lineHeight,
      ...(isWeb ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : null),
    },
    firstLine: {
      paddingRight: bySizing(ICON_BUTTON_SIZES.small),
    },
    // As tall as the first line with its padding, so the glyph centres on that line. The glyph,
    // not the button frame, sits on the block's padding.
    copy: {
      position: "absolute",
      top: 0,
      right: mapLayout(iconButtonChromeHang("small"), (hang) => theme.spacing[3] + hang),
      height: lineHeight + theme.spacing[2] * 2,
      justifyContent: "center",
    },
  };
});
