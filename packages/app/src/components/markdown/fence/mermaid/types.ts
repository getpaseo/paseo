import type { TextStyle } from "react-native";
import type { CodeFencePhase } from "../registry";
export interface MarkdownFenceRendererProps {
  code: string;
  phase: CodeFencePhase;
  inheritedStyles: TextStyle;
  textStyle: TextStyle;
}
