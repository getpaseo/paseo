import { codegenNativeComponent } from "react-native";
import type { CodegenTypes, HostComponent, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
  /** Exact raw UTF-16 prompt string rendered verbatim (zero Markdown parsing). */
  source: string;
  /** Accessible label for assistive technology; defaults to `source` when omitted. */
  accessibilityLabel?: string;
  /** JSON-encoded array of `PromptTokenSpec` matching `source`. */
  tokensJson?: string;
  /** JSON-encoded array of `{ startUtf16, endUtf16 }` Chat Find match ranges in raw `source`. */
  highlightRangesJson?: string;
  /** Index of the active Chat Find match inside `highlightRangesJson`, or `-1` when none. */
  activeHighlightIndex?: CodegenTypes.WithDefault<CodegenTypes.Int32, -1>;
  fontFamily: string;
  fontSize: CodegenTypes.Double;
  lineHeight: CodegenTypes.Double;
  textColor: string;
  selectionColor: string;
  matchHighlightColor?: string;
  activeMatchHighlightColor?: string;
  activeMatchOutlineColor?: string;
  filePillBackgroundColor: string;
  filePillTextColor: string;
  accentPillBackgroundColor: string;
  accentPillTextColor: string;
  pillOutlineColor: string;
  tooltipBackgroundColor?: string;
  tooltipTextColor?: string;
  tooltipBorderColor?: string;
}

type PromptTextViewType = HostComponent<NativeProps>;

export default codegenNativeComponent<NativeProps>("PaseoPromptTextView", {
  interfaceOnly: true,
}) as PromptTextViewType;
