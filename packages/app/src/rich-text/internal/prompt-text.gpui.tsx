import { useMemo, type ReactElement } from "react";
import { StyleSheet } from "react-native";
import { withUnistyles } from "react-native-unistyles";
// The package is not an npm workspace; the GPUI host autolinks it by path.
import { PromptTextView, encodePromptTokens } from "../../../../paseo-rich-prompt/src";
import type { PromptTextProps } from "../prompt/types";
import {
  extractPromptTextViewStyle,
  promptTextThemeProps,
  resolvePromptTextTypography,
  tokenizePromptSpecs,
  type GpuiPromptTextThemeProps,
} from "./gpui-prompt-adapter";

type ThemedPromptTextProps = Omit<PromptTextProps, "style"> & {
  // Not `style`: `withUnistyles` takes a prop of that name over.
  textStyle: PromptTextProps["style"];
  themeProps: GpuiPromptTextThemeProps;
};

function GpuiPromptText({
  source,
  prompt,
  textStyle,
  testID,
  themeProps,
}: ThemedPromptTextProps): ReactElement {
  const tokensJson = useMemo(
    () => encodePromptTokens(tokenizePromptSpecs(prompt, source, "sent")),
    [prompt, source],
  );
  const flatStyle = useMemo(() => StyleSheet.flatten(textStyle), [textStyle]);
  const typography = useMemo(
    () => resolvePromptTextTypography(flatStyle, themeProps),
    [flatStyle, themeProps],
  );
  const viewStyle = useMemo(() => extractPromptTextViewStyle(flatStyle), [flatStyle]);

  return (
    <PromptTextView
      style={viewStyle}
      testID={testID}
      source={source}
      tokensJson={tokensJson}
      fontFamily={typography.fontFamily}
      fontSize={typography.fontSize}
      lineHeight={typography.lineHeight}
      textColor={typography.textColor}
      selectionColor={themeProps.selectionColor}
      matchHighlightColor={themeProps.matchHighlightColor}
      activeMatchHighlightColor={themeProps.activeMatchHighlightColor}
      activeMatchOutlineColor={themeProps.activeMatchOutlineColor}
      filePillBackgroundColor={themeProps.filePillBackgroundColor}
      filePillTextColor={themeProps.filePillTextColor}
      accentPillBackgroundColor={themeProps.accentPillBackgroundColor}
      accentPillTextColor={themeProps.accentPillTextColor}
      pillOutlineColor={themeProps.pillOutlineColor}
      tooltipBackgroundColor={themeProps.tooltipBackgroundColor}
      tooltipTextColor={themeProps.tooltipTextColor}
      tooltipBorderColor={themeProps.tooltipBorderColor}
    />
  );
}

const ThemedGpuiPromptText = withUnistyles(GpuiPromptText);

const textTheme = (theme: Parameters<typeof promptTextThemeProps>[0]) => ({
  themeProps: promptTextThemeProps(theme),
});

export function PromptText({ style, ...props }: PromptTextProps): ReactElement {
  return <ThemedGpuiPromptText {...props} textStyle={style} uniProps={textTheme} />;
}
