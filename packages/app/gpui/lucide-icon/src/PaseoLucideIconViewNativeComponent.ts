import { codegenNativeComponent } from "react-native";
import type { CodegenTypes, ColorValue, HostComponent, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
  /** Kebab-case Lucide icon slug (for example `"circle-alert"`). */
  iconName: string;
  /** Icon size in logical points (default 24). */
  size?: CodegenTypes.WithDefault<CodegenTypes.Float, 24>;
  /** Resolved stroke color; omitted or transparent suppresses the stroke pass. */
  strokeColor?: ColorValue;
  /** Resolved fill color; omitted or transparent suppresses the fill pass. */
  fillColor?: ColorValue;
  /** Effective stroke width in Lucide's 24x24 viewBox units (default 2). */
  strokeWidth?: CodegenTypes.WithDefault<CodegenTypes.Float, 2>;
}

export default codegenNativeComponent<NativeProps>("PaseoLucideIconView", {
  interfaceOnly: true,
}) as HostComponent<NativeProps>;
