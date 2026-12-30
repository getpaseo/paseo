import { codegenNativeComponent, type CodegenTypes, type ViewProps } from "react-native";

export type ControlStateEvent = Readonly<{
  hovered: boolean;
  pressed: boolean;
  maximized: boolean;
}>;

export interface NativeProps extends ViewProps {
  action?: CodegenTypes.WithDefault<"minimize" | "maximize" | "close", "close">;
  disabled?: CodegenTypes.WithDefault<boolean, false>;
  onControlStateChange?: CodegenTypes.DirectEventHandler<ControlStateEvent>;
}

export default codegenNativeComponent<NativeProps>("DesktopWindowControl");
