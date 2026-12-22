import { codegenNativeComponent } from "react-native";
import type { CodegenTypes, HostComponent, ViewProps } from "react-native";

export interface NativeProps extends ViewProps {
  sessionId: string;
  fontFamily?: string;
  fontSize?: CodegenTypes.Float;
  /** Whether the user can see the view. A hidden view is never repainted. */
  presented: boolean;
}

export default codegenNativeComponent<NativeProps>("PaseoGhosttyTerminalView", {
  interfaceOnly: true,
}) as HostComponent<NativeProps>;
