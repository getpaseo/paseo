import type { ReactElement } from "react";
import type { StyleProp, TextStyle } from "react-native";
import type { Theme } from "@/styles/theme";

/** How a tool row paints its text and glyphs in its current state. */
export interface QualifierPaint {
  textStyle: StyleProp<TextStyle>;
  iconColorMapping: (theme: Theme) => { color: string };
}

/**
 * What a tool row shows between its labels. It takes its paint from the row, so hover, expansion
 * and the running highlight reach it as they reach the labels.
 */
export type RenderQualifier = (paint: QualifierPaint) => ReactElement;
